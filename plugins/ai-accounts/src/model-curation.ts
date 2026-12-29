import { modelUsers } from './thread-agent.ts'
import { Efforts, type ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Record } from 'effect'
import { type Account, AccountNotFound, InvalidAccount } from './contracts.ts'
import { maintainedEffortsOf } from './maintained-models.ts'
import { type AccountModelRow, type AccountModelSettings, type AccountModelSettingsChange } from './panel-contracts.ts'
import { defaultModelSettings, type Store, type StoredModelSettings } from './store.ts'

/**
 * Port of `@dshfiles/ai-accounts` 0.1.0 (MIT, ~/dev/dshfiles/plugins/@dshfiles/ai-accounts/src/model-curation.tsx,
 * `model-curation-model.ts`, `account-model-settings.ts`): one account's model curation, the rules DSH's Models tab ran
 * in the browser, moved behind `accounts.modelSettings` and `accounts.modelSettings.update` so the CLI, an agent and the
 * panel see one answer. Inheriting pauses the account's choices without dropping them; editing a row resumes them; a
 * context window is not curation, so it applies while inheriting.
 */

/** What one catalog read gave for an account: the model ids, and the efforts and windows known for each. */
export interface AccountCatalog {
  readonly models: ReadonlyArray<{ readonly id: string; readonly contextWindow: number | null; readonly efforts: ReadonlyArray<ReasoningEffort> }>
  readonly state: 'discovered' | 'configured' | 'unread' | 'excluded' | 'unavailable'
  readonly detail: string
}

/** The caps offered below a model's own window, the steps DSH's context column lists. */
const windowSteps = [32_000, 64_000, 128_000, 200_000, 272_000, 400_000, 500_000, 1_000_000]

const contextChoices = (window: number | null): ReadonlyArray<number> => (window === null ? [] : windowSteps.filter(step => step < window))

/** What applies now: the stored choices, or (inheriting) none of them but the windows. */
const effective = (stored: StoredModelSettings): StoredModelSettings =>
  stored.inherit ? { ...defaultModelSettings, contextWindows: stored.contextWindows, defaultEffort: null } : stored

/** `ids` in display order: favourites, then the account's order, then the order given. */
const rankedIds = (ids: ReadonlyArray<string>, settings: StoredModelSettings): ReadonlyArray<string> => {
  const position = (id: string) => {
    const index = settings.order.indexOf(id)
    return index === -1 ? Number.POSITIVE_INFINITY : index
  }
  const favourite = (id: string) => (settings.favorites.includes(id) ? 0 : 1)
  return ids
    .map((id, index) => ({ id, index }))
    .sort((left, right) => favourite(left.id) - favourite(right.id) || position(left.id) - position(right.id) || left.index - right.index)
    .map(entry => entry.id)
}

/** Every model id the account offers, in display order. */
const orderedIds = (catalog: AccountCatalog, stored: StoredModelSettings): ReadonlyArray<string> => {
  const settings = effective(stored)
  return rankedIds([...new Set([...catalog.models.map(model => model.id), ...settings.custom])], settings)
}

/** The account's settings over its catalog, as `accounts.modelSettings` answers them. */
const settingsView = (account: Account, catalog: AccountCatalog, stored: StoredModelSettings): AccountModelSettings => {
  const settings = effective(stored)
  const listed = new Map(catalog.models.map(model => [model.id, model]))
  const models = orderedIds(catalog, stored).map((id): AccountModelRow => {
    // A model added by hand takes what this plugin keeps for its CLI.
    const efforts = listed.get(id)?.efforts ?? (account.kind === 'api' ? [] : maintainedEffortsOf(account.kind, id))
    const effort = efforts.find(effort => effort === settings.efforts[id]) ?? null
    const autoEffort = efforts.find(effort => effort === settings.defaultEffort) ?? null
    const contextWindow = listed.get(id)?.contextWindow ?? null
    const override = settings.contextWindows[id] ?? null
    const shown = !settings.hidden.includes(id)
    const favorite = settings.favorites.includes(id)
    const custom = settings.custom.includes(id)
    const overridden = !stored.inherit && (effort !== null || autoEffort !== null || !shown || favorite || settings.order.includes(id) || custom)
    return {
      id,
      efforts,
      effort,
      autoEffort,
      contextWindow,
      contextWindowChoices: contextChoices(contextWindow),
      contextWindowOverride: override,
      shown,
      favorite,
      custom,
      overridden,
    }
  })
  return {
    account: account.id,
    kind: account.kind,
    inherit: stored.inherit,
    defaultEffort: stored.defaultEffort,
    effortChoices: Efforts.among(models.flatMap(model => model.efforts)),
    models,
    shown: models.filter(model => model.shown).length,
    available: models.length,
    catalog: { state: catalog.state, detail: catalog.detail },
  }
}

const invalid = (message: string, hint: string) => Effect.fail(new InvalidAccount({ message, hint }))

const toggled = (ids: ReadonlyArray<string>, id: string, included: boolean): ReadonlyArray<string> =>
  included ? [...new Set([...ids, id])] : ids.filter(candidate => candidate !== id)

const listHint = (account: string) => `List the account's models with accounts.modelSettings { "account": "${account}" }.`

/** `record` without `id`, then with `id` set to `value` unless it is null. */
const withEntry = <A>(record: Record.ReadonlyRecord<string, A>, id: string, value: A | null): Record.ReadonlyRecord<string, A> => {
  const rest = Record.filter(record, (_, key) => key !== id)
  return value === null ? rest : { ...rest, [id]: value }
}

/**
 * One change applied to the stored settings, checked against what the account offers: a per-model field names a model
 * it lists, an effort is one the model takes, a cap is below the catalog's window. Anything but a window or an explicit
 * `inherit` switches the account to its own settings, as editing a row does in DSH.
 */
const applyChange = Effect.fn('change apply')(function* (
  account: Account,
  catalog: AccountCatalog,
  stored: StoredModelSettings,
  change: AccountModelSettingsChange,
): Effect.fn.Return<StoredModelSettings, InvalidAccount> {
  const view = settingsView(account, catalog, stored)
  let next: StoredModelSettings = stored
  let customizes = false
  const efforts: ReadonlyArray<string> = view.effortChoices
  if (change.defaultEffort !== undefined) {
    if (change.defaultEffort !== null && !efforts.includes(change.defaultEffort))
      return yield* invalid(
        `${account.displayName} takes no reasoning effort ${change.defaultEffort}`,
        efforts.length === 0 ? 'Leave the default effort on Auto: this account takes no effort.' : `Pick one of ${efforts.join(', ')}, or null for Auto.`,
      )
    next = { ...next, defaultEffort: change.defaultEffort }
    customizes = true
  }
  if (change.addModel !== undefined) {
    const id = change.addModel
    if (view.models.some(model => model.id === id))
      return yield* invalid(`${account.displayName} already offers ${id}`, 'Show it with `shown: true` instead of adding it again.')
    next = { ...next, custom: [...next.custom, id] }
    customizes = true
  }
  if (change.removeModel !== undefined) {
    const id = change.removeModel
    if (!next.custom.includes(id)) return yield* invalid(`${id} was not added by hand on ${account.displayName}`, listHint(account.id))
    next = {
      ...next,
      custom: next.custom.filter(candidate => candidate !== id),
      hidden: next.hidden.filter(candidate => candidate !== id),
      favorites: next.favorites.filter(candidate => candidate !== id),
      order: next.order.filter(candidate => candidate !== id),
    }
    customizes = true
  }
  if (change.showAll !== undefined) {
    const ids = view.models.map(model => model.id)
    next = { ...next, hidden: change.showAll ? next.hidden.filter(id => !ids.includes(id)) : [...new Set([...next.hidden, ...ids])] }
    customizes = true
  }
  const perModel = [change.shown, change.favorite, change.effort, change.contextWindow, change.move].some(field => field !== undefined)
  if (perModel) {
    const id = change.model
    if (id === undefined) return yield* invalid('a per-model change needs `model`', listHint(account.id))
    const row = view.models.find(model => model.id === id)
    if (row === undefined) return yield* invalid(`${account.displayName} offers no model ${id}`, listHint(account.id))
    if (change.shown !== undefined) {
      next = { ...next, hidden: toggled(next.hidden, id, !change.shown) }
      customizes = true
    }
    if (change.favorite !== undefined) {
      next = { ...next, favorites: toggled(next.favorites, id, change.favorite) }
      customizes = true
    }
    if (change.effort !== undefined) {
      if (change.effort !== null && !row.efforts.some(effort => effort === change.effort))
        return yield* invalid(
          `${id} takes no reasoning effort ${change.effort}`,
          row.efforts.length === 0 ? `${id} takes no effort: leave it on Auto.` : `Pick one of ${row.efforts.join(', ')}, or null for Auto.`,
        )
      next = { ...next, efforts: withEntry(next.efforts, id, change.effort) }
      customizes = true
    }
    if (change.contextWindow !== undefined) {
      if (change.contextWindow !== null && !row.contextWindowChoices.includes(change.contextWindow))
        return yield* invalid(
          `${change.contextWindow} tokens is not a window ${id} can be capped to`,
          row.contextWindowChoices.length === 0
            ? `The catalog lists no window for ${id}: leave it on its default.`
            : `Pick one of ${row.contextWindowChoices.join(', ')}, or null for the default.`,
        )
      next = { ...next, contextWindows: withEntry(next.contextWindows, id, change.contextWindow) }
    }
    if (change.move !== undefined) {
      const ids = view.models.map(model => model.id)
      const index = ids.indexOf(id)
      const target = change.move === 'up' ? index - 1 : index + 1
      if (target >= 0 && target < ids.length) {
        const reordered = [...ids]
        reordered.splice(index, 1)
        reordered.splice(target, 0, id)
        next = { ...next, order: reordered }
      }
      customizes = true
    }
  }

  if (change.inherit !== undefined) return { ...next, inherit: change.inherit }
  return customizes ? { ...next, inherit: false } : next
})

/** The two operations over the store, with the catalog read the plugin owns. */
export const makeModelCuration = (deps: {
  readonly agents: Readonly<Record<string, string>>
  readonly store: Store
  readonly catalogOf: (account: Account) => Effect.Effect<AccountCatalog, never, Kernel>
}) => {
  const require = (id: string) =>
    deps.store
      .get(id)
      .pipe(
        Effect.flatMap(found =>
          Option.isSome(found)
            ? Effect.succeed(found.value.account)
            : Effect.fail(new AccountNotFound({ account: id, hint: 'List the accounts with accounts.list, or add one with accounts.add.' })),
        ),
      )

  const read = Effect.fn('accounts model settings read')(function* (input: { readonly account: string }) {
    const account = yield* require(input.account)
    const [catalog, stored] = yield* Effect.all([deps.catalogOf(account), deps.store.modelSettings(account.id)])
    yield* Effect.annotateCurrentSpan({ account: account.id, models: catalog.models.length })

    return settingsView(account, catalog, stored)
  })

  const update = Effect.fn('accounts model settings update')(function* (change: AccountModelSettingsChange) {
    const account = yield* require(change.account)
    const [catalog, stored] = yield* Effect.all([deps.catalogOf(account), deps.store.modelSettings(account.id)])
    yield* applyChange(account, catalog, stored, change)
    if (change.removeModel !== undefined && change.forceRemoveModel !== true) {
      const runtimes = Object.keys(deps.agents).filter(id => deps.agents[id] === account.kind)
      const users = yield* modelUsers(account.id, change.removeModel, runtimes).pipe(
        Effect.catch(() => invalid('Could not check model usage', 'Check the thread and agent settings and retry.')),
      )
      if (users.length > 0)
        return yield* Effect.fail(
          new InvalidAccount({
            modelUses: users,
            message:
              change.removeModel +
              ' is still used by ' +
              users.map(use => (use.kind === 'default' ? 'default for new threads' : [use.kind, use.id, use.setting.toLowerCase()].join(' '))).join(', '),
            hint: 'Choose another model there first, or set forceRemoveModel to true to remove it anyway. Those routes may fail.',
          }),
        )
    }
    // Reading the catalog and scanning the routes is slow, so the change applies to the settings as they are now: another
    // panel may have saved its own while it ran.
    const current = yield* deps.store.modelSettings(account.id)
    const next = yield* applyChange(account, catalog, current, change)
    yield* deps.store.saveModelSettings(account.id, next)
    yield* Effect.annotateCurrentSpan({ account: account.id })

    return settingsView(account, catalog, next)
  })

  /**
   * What a picker offers through this account out of the ids its CLI listed, in the Models tab's order: hidden ones left
   * out, favourites first, then the account's own order (none of it while the account inherits).
   */
  const pickerChoicesOf = (account: string, ids: ReadonlyArray<string>) =>
    Effect.map(deps.store.modelSettings(account), (stored): ReadonlyArray<{ readonly id: string; readonly favorite: boolean }> => {
      const settings = effective(stored)
      return rankedIds(
        ids.filter(id => !settings.hidden.includes(id)),
        settings,
      ).map(id => ({ id, favorite: settings.favorites.includes(id) }))
    })

  return { read, update, pickerChoicesOf }
}
