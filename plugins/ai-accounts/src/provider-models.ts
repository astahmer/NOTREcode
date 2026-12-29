import type { ChangeStep } from '@notrecode/runtime-contracts/approved-changes'
import { Record, type Schema } from 'effect'
import { AntigravityModels } from './antigravity-models.ts'
import type { AccountId, AccountKind } from './contracts.ts'
import type { ProviderModelRow, ProviderModels } from './panel-contracts.ts'

/**
 * One provider's allowed models, as the Accounts page's row draws them: the ids a person set beside the ids that
 * provider's CLI answers, so every account of that provider can be read at a glance. The list is the provider's own
 * setting (`ai-accounts.cli.<kind>.only`, inside the `cli` field every CLI override lives in), read at every call and
 * never copied into an account, which is why an account added later follows it without anything to do
 * (plans/work/provider-models.md).
 */

/** The ids a provider's CLI answers, and the aliases among them (`opus` resolving to `claude-opus-5-6`). */
export interface ProviderCatalog {
  readonly ids: ReadonlyArray<string>
  readonly aliases: Readonly<Record<string, string>> | undefined
}

/** What one change asks a provider's list to become, before anything is written. */
export type ProviderListChange =
  /** Take the list away: every model, including the ones the provider ships later. */
  | { readonly _tag: 'every' }
  | { readonly _tag: 'list'; readonly ids: ReadonlyArray<string> }
  /**
   * Nothing to write, and nothing to answer: `every model` when `allow` alone arrives at a provider nobody limited (so
   * every model is already allowed), `same models` when the change would leave the list exactly as it stands.
   */
  | { readonly _tag: 'unchanged'; readonly why: 'every model' | 'same models' }
  /** Two intents in one call, named as they came: a person can answer one question, not two. */
  | { readonly _tag: 'mixed'; readonly given: ReadonlyArray<string> }
  /** The change would leave the provider allowing nothing, so every turn would be refused. */
  | { readonly _tag: 'empty' }
  /** Ids this provider knows nothing of: no model it offers, and no alias of one, so nothing would resolve to them. */
  | { readonly _tag: 'unknown'; readonly ids: ReadonlyArray<string> }

/** What a caller may name: ids to add, ids to take out, the whole list at once, or the list taken away. */
export interface ProviderListChangeInput {
  readonly allow?: ReadonlyArray<string> | undefined
  readonly disallow?: ReadonlyArray<string> | undefined
  /** The whole list: replaces what stands instead of adding to it, and `[]` says no model at all. */
  readonly only?: ReadonlyArray<string> | undefined
  readonly every?: boolean | undefined
}

const isObject = (value: Schema.Json | undefined): value is Readonly<Record<string, Schema.Json>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The one write of a provider's list: the `cli` field it leaves, and the call that makes it. */
interface ProviderListWrite {
  readonly value: Schema.Json
  readonly step: ChangeStep
}

/** The `cli` field as it stands, entry by entry: every CLI override the installation already holds. */
const cliField = (cli: Schema.Json): Record<string, Schema.Json> => {
  const kept: Record<string, Schema.Json> = {}
  if (!isObject(cli)) return kept
  for (const [kind, override] of Object.entries(cli)) if (isObject(override)) kept[kind] = override

  return kept
}

export class ProviderLists {
  /** The id a name means on this provider: an alias becomes the model it names (`opus` → `claude-opus-5-6`). */
  static readonly resolvedId = (id: string, aliases: Readonly<Record<string, string>> | undefined): string => {
    const target = aliases?.[id]

    return target === undefined || target === '' ? id : target
  }

  /** Those ids as models: each alias resolved, one row per model, in the order they were named. */
  static readonly models = (ids: ReadonlyArray<string>, aliases: Readonly<Record<string, string>> | undefined): ReadonlyArray<string> => [
    ...new Set(ids.map(id => ProviderLists.resolvedId(id, aliases))),
  ]

  /** One row per id: what a person set first, in their own order, then what the CLI offers and it leaves out. */
  static readonly rows = (input: { readonly list: ReadonlyArray<string> | null; readonly catalog: ProviderCatalog }): ReadonlyArray<ProviderModelRow> => {
    const offered = new Set(input.catalog.ids)
    const aliases = input.catalog.aliases ?? {}
    const named = input.list ?? []
    const tail = input.catalog.ids.filter(id => !named.includes(id))

    return [...new Set([...named, ...tail])].map(id => ({
      id,
      allowed: input.list === null || named.includes(id),
      offered: offered.has(id),
      aliasOf: aliases[id] ?? null,
    }))
  }

  /**
   * The answer: the list (`null` when nobody set one, which is every model including the ones a provider ships later),
   * the rows, the counts the row line shows, where the list bites beyond this app, and how many accounts still lack it.
   */
  static readonly answer = (input: {
    readonly kind: AccountKind
    readonly accounts: ReadonlyArray<AccountId>
    readonly list: ReadonlyArray<string> | null
    readonly catalog: ProviderCatalog
    readonly enforcedBy: ProviderModels['enforcedBy']
    readonly outOfSync: number
    readonly leftInPlace?: ProviderModels['leftInPlace'] | undefined
    readonly note?: string | undefined
  }): ProviderModels => {
    const models = ProviderLists.rows({ list: input.list, catalog: input.catalog })
    // An alias is a second name for a model, never a model of its own, so the counts a person reads leave the alias rows
    // out (`opus` is not a tenth model beside the eight it names); the row shows each alias beside its model instead.
    const real = models.filter(model => model.aliasOf === null)
    const allowed = real.filter(model => model.allowed).length
    const offered = real.filter(model => model.offered).length

    return {
      kind: input.kind,
      accounts: [...input.accounts],
      list: input.list === null ? null : [...input.list],
      models: [...models],
      counts: { allowed, offered, notAllowed: real.filter(model => model.offered && !model.allowed).length, accounts: input.accounts.length },
      enforcedBy: input.enforcedBy,
      outOfSync: input.outOfSync,
      leftInPlace: input.leftInPlace ?? { accounts: [], keys: [] },
      note: input.note ?? null,
    }
  }

  /**
   * What a person reads when a cleared list cannot lift the limit everywhere: those profiles keep the keys, because this
   * installation never recorded writing them, so only a hand takes them away.
   */
  static readonly leftInPlaceNote = (accounts: ReadonlyArray<AccountId>, keys: ReadonlyArray<string>): string =>
    accounts.length === 0
      ? ''
      : `${accounts.length === 1 ? '1 account keeps' : `${accounts.length} accounts keep`} ${keys.join(' and ')} in its settings.json, because this installation never recorded writing them: remove ${keys.join(' and ')} from that profile by hand to lift ${accounts.length === 1 ? 'it' : 'them'}.`

  /**
   * The list a change asks for, worked out before it is written and before a person is asked, so the words a person
   * reads and the list that is saved are the same list: the ids kept keep their place, the disallowed ones go, the
   * allowed ones are added in their order. Aliases resolve here, once, so `opus` and `claude-opus-5-6` are one id
   * everywhere after this point, and a list never holds an alias beside the model it names.
   */
  static readonly after = (input: {
    readonly list: ReadonlyArray<string> | null
    /** The ids this provider's CLI offers now: what `disallow` starts from when nobody set a list. */
    readonly offered: ReadonlyArray<string>
    readonly aliases?: Readonly<Record<string, string>> | undefined
    readonly change: ProviderListChangeInput
  }): ProviderListChange => {
    const aliases = input.aliases ?? {}
    const named = ProviderLists.models(input.change.allow ?? [], aliases)
    const dropped = ProviderLists.models(input.change.disallow ?? [], aliases)
    const stated = input.change.only
    const away = input.change.every === true
    const given = [
      ...(stated === undefined ? [] : ['only']),
      ...(away ? ['every'] : []),
      ...(input.change.allow === undefined ? [] : ['allow']),
      ...(input.change.disallow === undefined ? [] : ['disallow']),
    ]
    // `only` states the whole list and `every` takes it away: either one with ids is two questions at once.
    if (given.length > 1 && (stated !== undefined || away)) return { _tag: 'mixed', given }
    if (away) return { _tag: 'every' }
    const asked = ProviderLists.models(stated ?? named, aliases)
    // A name nothing resolves to is refused rather than stored, and `disallow` is held to the same rule: taking an id
    // nobody knows out of the models the CLI offers removes nothing and would store the whole catalog as a fixed list,
    // so every model that CLI ships next would be off without anyone saying so. An id the list already names is known
    // by definition. Both are worked out first, so a list that would not move is nothing to write.
    const known = new Set([...input.offered, ...(input.list ?? []), ...Object.keys(aliases)])
    const unknown = [...asked, ...dropped].filter(id => !known.has(id))
    if (unknown.length > 0) return { _tag: 'unknown', ids: [...new Set(unknown)] }
    if (stated !== undefined) return stated.length === 0 ? { _tag: 'empty' } : ProviderLists.narrowed([...new Set(asked)], input.list)
    // With no list set there is nothing to add to: `disallow` starts from the models the CLI offers now, and `allow`
    // alone leaves every model allowed, which is what it already is.
    const base = input.list ?? (dropped.length > 0 ? ProviderLists.models(input.offered, aliases) : null)
    if (base === null) return { _tag: 'unchanged', why: 'every model' }
    const ids = [...new Set([...base.filter(id => !dropped.includes(id)), ...named])]

    return ids.length === 0 ? { _tag: 'empty' } : ProviderLists.narrowed(ids, input.list)
  }

  /**
   * The model a turn runs when it names none: the first id the list allows that the provider still offers, and the first
   * of the list when nothing was ever read for it (a build keeps ids, and a list nobody read is not a list of retired
   * ones). `null` only when a reading exists and none of the list's ids is in it: then nothing in the list can run, which
   * is a refusal rather than a model nobody allowed.
   */
  static readonly runnable = (input: { readonly list: ReadonlyArray<string>; readonly offered: ReadonlyArray<string> }): string | null => {
    if (input.list.length === 0) return null
    if (input.offered.length === 0) return input.list[0] ?? null
    const offered = new Set(input.offered)

    return input.list.find(id => offered.has(id)) ?? null
  }

  /**
   * What a person reads when a list allows none of the models its CLI lists: the setting, and the ids to put in it. A list
   * made while Antigravity's ids still named a level (`gemini-4-neon-high`) gets the same models by their ids of today.
   */
  static readonly noneListed = (input: { readonly kind: AccountKind; readonly only: ReadonlyArray<string>; readonly listed: ReadonlyArray<string> }) => {
    const bases = input.kind === 'antigravity' ? input.only.flatMap(id => AntigravityModels.withoutLevel(id) ?? []) : []
    const today = [...new Set(bases)].filter(id => input.listed.includes(id))
    const command = (ids: ReadonlyArray<string>) => `\`notre accounts models allow ${input.kind} ${ids.map(id => `--only ${id}`).join(' ')}\``

    return {
      message: `ai-accounts.cli.${input.kind}.only names no model ${input.kind} lists: ${input.only.join(', ')}`,
      hint:
        today.length === 0
          ? `It lists ${ProviderLists.describe(input.listed)}. Allow the ones you want, for example ${command(input.listed.slice(0, 1))}.`
          : `Allow the same models by their ids of today: ${command(today)}.`,
    }
  }

  /** A list worked out from the one that stands: the change itself, or `unchanged` when it holds exactly those ids. */
  static readonly narrowed = (ids: ReadonlyArray<string>, stands: ReadonlyArray<string> | null): ProviderListChange =>
    stands !== null && stands.length === ids.length && stands.every((id, at) => id === ids[at])
      ? { _tag: 'unchanged', why: 'same models' }
      : { _tag: 'list', ids }

  /**
   * The card's line: every model the change adds and every model it takes away, written out, then how many models stay
   * allowed. Nothing is shortened here — a person answering yes has to read the model that is being added, however long
   * the catalog grows. A refusal keeps the short form (`describe`). An alias is a second name for a model, never a model
   * of its own, so it is never counted here.
   */
  static readonly describeChange = (input: {
    readonly kind: string
    readonly before: ReadonlyArray<string> | null
    readonly after: ProviderListChange
    readonly offered: ReadonlyArray<string>
    readonly aliases?: Readonly<Record<string, string>> | undefined
  }): string => {
    if (input.after._tag === 'every') return `allows every model again, including the ones ${input.kind} ships later`
    if (input.after._tag !== 'list') return `leaves the list as it is, so nothing changes`
    const aliases = input.aliases ?? {}
    const offered = ProviderLists.models(input.offered, aliases)
    const before = ProviderLists.models(input.before ?? input.offered, aliases)
    const ids = ProviderLists.models(input.after.ids, aliases)
    const added = ids.filter(id => !before.includes(id))
    const removed = before.filter(id => !ids.includes(id))
    const parts = [
      ...(added.length === 0 ? [] : [`adds ${added.join(', ')}`]),
      ...(removed.length === 0 ? [] : [`takes away ${removed.join(', ')}`]),
      `${ids.length} of the ${offered.length} models ${input.kind} offers would be allowed`,
    ]

    return parts.join('; ')
  }

  /** Why a change cannot be applied, in the words whoever hears it gets: an agent's refusal or a person's error. */
  static readonly refusal = (input: {
    readonly kind: string
    readonly after: ProviderListChange
  }): { readonly message: string; readonly hint: string } | null => {
    if (input.after._tag === 'mixed')
      return {
        message: `this change asks for ${input.after.given.join(' and ')} at once, and a person can answer one question, not two`,
        hint: '`only` states the whole list, `every` takes it away, `allow` adds ids and `disallow` takes them out: send `only` with the exact ids, or `every` alone.',
      }
    if (input.after._tag === 'empty')
      return {
        message: `${input.kind} would allow no model at all, so every turn would be refused`,
        hint: 'Allow at least one id, or take the provider’s accounts away instead (`notre accounts disable <id>`).',
      }
    if (input.after._tag === 'unknown')
      return {
        message: `${input.kind} knows no model called ${input.after.ids.join(', ')}`,
        hint: `\`notre accounts models allowed ${input.kind}\` lists the ids it offers; an alias among them (Claude's \`opus\`) stands for the model it names.`,
      }

    return null
  }

  /**
   * The one call that stores a provider's list: the `ai-accounts.cli` field, written whole because the config registry
   * carries one level of a plugin's config and `cli.<kind>.only` sits under it. Every other provider, and every other
   * override of this one (`models`, `extraModels`, `fastMode`, `binary`, `args`), is written back exactly as it stands;
   * `null` removes this provider's `only` alone, which is what "every model, including the ones it ships later" is.
   * The value the write leaves at that path comes back beside the call, so a card is held to what it will store.
   */
  static readonly write = (cli: Schema.Json, kind: string, value: ReadonlyArray<string> | null): ProviderListWrite => {
    const key = 'ai-accounts.cli'
    const field = cliField(cli)
    const held = field[kind]
    const entry = { ...(isObject(held) ? held : {}) }
    if (value === null) delete entry['only']
    else entry['only'] = [...value]
    const written = Record.isEmptyRecord(entry) ? Record.remove(field, kind) : Record.set(field, kind, entry)

    return { value: written, step: { operationId: 'config.set', input: { key, value: written } } }
  }

  /**
   * What an ask was made against, and what it asks for: the service keeps one request per stamp, so the same ask against
   * the same list is one card, and a list that moved (or another change of it) is another ask.
   */
  static readonly stamp = (input: { readonly kind: string; readonly list: ReadonlyArray<string> | null; readonly after: ProviderListChange }): string =>
    JSON.stringify([input.kind, input.list, input.after])

  /**
   * Every id a list holds, written out, for the card: a person answering yes has to see which model is being added or
   * taken away, so nothing is shortened here (`describe` is for refusals, which must not grow with the catalog).
   */
  static readonly full = (list: ReadonlyArray<string> | null, kind: string): string => {
    if (list === null) return `every model ${kind} offers, and the ones it ships later`
    if (list.length === 0) return 'no model'

    return list.join(', ')
  }

  /**
   * A list as a person reads it in one line: `every model`, at most five ids and a count of the rest, so a refusal never
   * grows with the catalog.
   */
  static readonly describe = (list: ReadonlyArray<string> | null): string => {
    if (list === null) return 'every model'
    if (list.length === 0) return 'no model'
    const shown = list.slice(0, 5).join(', ')

    return list.length > 5 ? `${shown} and ${list.length - 5} more` : shown
  }
}
