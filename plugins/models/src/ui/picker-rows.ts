import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { Schema } from 'effect'
import { ModelInfo } from '../contracts.ts'

/**
 * What the picker reads of an `agents.list` row: the runtime, whether a CLI runs it, and the model ids it last
 * reported. Decoded here rather than imported, since agent-loop depends on models.
 */
export const PickerAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  harness: Schema.optionalKey(Schema.NullOr(Schema.String)),
  isDefault: Schema.Boolean,
  external: Schema.optionalKey(Schema.Boolean),
  available: Schema.optionalKey(Schema.Boolean),
  modelChoices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        accounts: Schema.Array(Schema.String),
        available: Schema.Boolean,
        efforts: Schema.Array(ReasoningEffort),
        description: Schema.optionalKey(Schema.String),
        resolves: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  modelCatalog: Schema.optionalKey(Schema.Struct({ state: Schema.String, detail: Schema.String })),
})
export type PickerAgent = typeof PickerAgent.Type

/** What the picker reads of an `accounts.list` row: who pays, whether it may, and its quota. */
export const AccountView = Schema.Struct({
  account: Schema.Struct({
    id: Schema.String,
    displayName: Schema.String,
    kind: Schema.String,
    provider: Schema.NullOr(Schema.String),
    enabled: Schema.Boolean,
  }),
  auth: Schema.NullOr(Schema.Struct({ state: Schema.String })),
  quota: Schema.NullOr(
    Schema.Struct({ exhausted: Schema.Boolean, exhaustedUntil: Schema.NullOr(Schema.Number), remainingPercent: Schema.NullOr(Schema.Number) }),
  ),
})
export type AccountView = typeof AccountView.Type

/** An account as the picker shows it: who pays, and whether it can pay right now. */
export const PickerAccount = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  provider: Schema.NullOr(Schema.String),
  /** Percent of the current window left; null when nobody measured it. */
  left: Schema.NullOr(Schema.Number),
  /** Why it cannot run a turn now (`Disabled`, `Signed out`, `Spent`); `''` when it can. */
  unavailable: Schema.String,
  /** When a spent account resets, epoch ms; null when unknown or not spent. */
  reset: Schema.NullOr(Schema.Number),
})
export type PickerAccount = typeof PickerAccount.Type

/** What the picker lists: the agents, the native models and the accounts that pay for them. */
export const PickerCatalog = Schema.Struct({
  agents: Schema.Array(PickerAgent),
  models: Schema.Array(ModelInfo),
  accounts: Schema.Array(PickerAccount),
})
export type PickerCatalog = typeof PickerCatalog.Type

export const emptyCatalog: PickerCatalog = { agents: [], models: [], accounts: [] }

const unavailableReason = (view: AccountView, spent: boolean): string => {
  if (!view.account.enabled) return 'Disabled'
  if (view.auth?.state === 'unauthenticated') return 'Signed out'
  return spent ? 'Spent' : ''
}

/**
 * One model the thread can run, under the provider or CLI that serves it, with every account that can pay for it (the
 * details pane picks one). `listModels`: a CLI whose model list nobody read yet, which reads it when picked (opening the
 * picker never starts a CLI, owner round 37).
 */
export interface PickerRow {
  readonly key: string
  readonly label: string
  readonly description?: string
  /** The runtime that lists the id (`codex`, `claude-code`…); `''` for a native model. */
  readonly agentId: string
  readonly model: string
  /** The exact id an alias row stands for today (`claude-opus-5-5` for `opus`); `''` for any other row. */
  readonly resolves: string
  readonly available: boolean
  /** The provider of a native model; `''` for a CLI's. */
  readonly provider: string
  /** The header it sits under: the CLI's name, or the native model's provider. */
  readonly group: string
  /** Who can pay for it, in the order the accounts list gave; empty when it needs no account. */
  readonly accounts: ReadonlyArray<PickerAccount>
  readonly listModels: boolean
  /** Why none of the CLI's models is offered and what to do about it: the row says it and nothing can be picked. */
  readonly notice?: string
  /** The reasoning efforts the model takes, least first; empty when it takes none. */
  readonly efforts: ReadonlyArray<ReasoningEffort>
}

interface PickerGroup {
  readonly key: string
  readonly title: string
  readonly rows: ReadonlyArray<PickerRow>
}

/** Disabled and signed-out accounts cannot run a turn; a spent one can, once the person confirms. */
const pickable = (account: PickerAccount) => account.unavailable === '' || account.unavailable === 'Spent'
const usable = (account: PickerAccount) => account.unavailable === ''

/** The models a person can pick, grouped by who serves them, and what a picked row and account mean for a thread. */
export class Picker {
  /** An `accounts.list` row as the picker shows it, read at `now` (a hold that ended is no longer spent). */
  static account(view: AccountView, now: number): PickerAccount {
    const spent = view.quota?.exhausted === true && (view.quota.exhaustedUntil === null || view.quota.exhaustedUntil > now)
    const measured = view.quota?.exhausted === true ? null : (view.quota?.remainingPercent ?? null)
    return {
      id: view.account.id,
      name: view.account.displayName,
      kind: view.account.kind,
      provider: view.account.provider,
      left: spent ? 0 : measured,
      unavailable: unavailableReason(view, spent),
      reset: spent ? (view.quota?.exhaustedUntil ?? null) : null,
    }
  }

  static rows(input: PickerCatalog & { readonly query: string }): ReadonlyArray<PickerRow> {
    const accounts = new Map(input.accounts.map(account => [account.id, account]))
    const terms = input.query.toLowerCase().split(/\s+/u).filter(Boolean)
    const external = input.agents.filter(agent => agent.external === true && agent.available !== false)
    const choiceRows = external.flatMap(agent => {
      const choices = agent.modelChoices ?? []
      const offered = new Set(choices.map(choice => choice.id))
      // An alias and the exact id it resolves to are one model: the alias row stands for both (it follows new releases),
      // and names the id beside it. An alias whose id the CLI did not list stays a plain row.
      const standsFor = (choice: (typeof choices)[number]) => (choice.resolves !== undefined && offered.has(choice.resolves) ? choice.resolves : '')
      const covered = new Set(choices.map(standsFor).filter(id => id !== ''))
      return choices
        .filter(choice => !covered.has(choice.id))
        .map((choice): PickerRow => {
          const payers = choice.accounts.flatMap(id => accounts.get(id) ?? [])
          const bare = choice.id.startsWith(`${agent.id}/`) ? choice.id.slice(agent.id.length + 1) : choice.id
          const resolves = standsFor(choice)
          return {
            key: `choice:${agent.id}:${choice.id}`,
            ...(choice.description?.trim() ? { description: choice.description.trim() } : {}),
            label: resolves === '' ? bare : `${bare} · ${resolves}`,
            model: choice.id,
            resolves,
            agentId: agent.id,
            provider: '',
            group: agent.name ?? agent.id,
            accounts: payers,
            // An accounts list that could not be read leaves the catalog's own word.
            available: payers.length === 0 ? choice.available : payers.some(pickable),
            listModels: false,
            efforts: choice.efforts,
          }
        })
    })
    const unread = external.flatMap((agent): ReadonlyArray<PickerRow> =>
      (agent.modelChoices ?? []).length > 0 || agent.modelCatalog?.state !== 'unread'
        ? []
        : [
            {
              key: `list:${agent.id}`,
              label: 'List models…',
              model: '',
              resolves: '',
              agentId: agent.id,
              provider: '',
              group: agent.name ?? agent.id,
              accounts: [],
              available: true,
              listModels: true,
              efforts: [],
            },
          ],
    )
    // An allow-list that names no model the CLI lists: the CLI keeps a row that says so instead of vanishing.
    const excluded = external.flatMap((agent): ReadonlyArray<PickerRow> =>
      agent.modelCatalog?.state !== 'excluded'
        ? []
        : [
            {
              key: `excluded:${agent.id}`,
              label: 'No model is allowed',
              model: '',
              resolves: '',
              agentId: agent.id,
              provider: '',
              group: agent.name ?? agent.id,
              accounts: [],
              available: false,
              listModels: false,
              notice: agent.modelCatalog.detail,
              efforts: [],
            },
          ],
    )
    const nativeRows = input.models.flatMap((model): ReadonlyArray<PickerRow> => {
      const payers = input.accounts.filter(account => account.kind === 'api' && account.provider === model.provider)
      if (payers.length === 0 && !model.available) return []
      return [
        {
          key: `model:${model.id}`,
          ...(model.description?.trim() ? { description: model.description.trim() } : {}),
          label: model.id.startsWith(`${model.provider}/`) ? model.id.slice(model.provider.length + 1) : model.id,
          model: model.id,
          resolves: '',
          agentId: '',
          provider: model.provider,
          group: model.provider,
          accounts: payers,
          available: payers.length === 0 ? model.available : payers.some(pickable),
          listModels: false,
          efforts: model.efforts ?? [],
        },
      ]
    })
    return [...choiceRows, ...unread, ...excluded, ...nativeRows].filter(row => {
      const names = row.accounts.map(account => `${account.name} ${account.id}`).join(' ')
      const searchable = `${row.model} ${row.resolves} ${row.provider} ${row.agentId} ${row.group} ${names}`.toLowerCase()
      return terms.every(term => searchable.includes(term))
    })
  }

  /** Rows under their provider or CLI, in first-seen order; groups with something to run first. */
  static groups(rows: ReadonlyArray<PickerRow>): ReadonlyArray<PickerGroup> {
    const groups = new Map<string, Array<PickerRow>>()
    for (const row of rows) groups.set(row.group, [...(groups.get(row.group) ?? []), row])
    return [...groups]
      .map(([title, listed]) => ({ key: `group:${title}`, title, rows: listed }))
      .toSorted((left, right) => Number(right.rows.some(row => row.available)) - Number(left.rows.some(row => row.available)))
  }

  /**
   * The account a person chose for this row: one the search names, else the thread's own (`selected`) when it can pay for
   * this row. None when nobody chose: a pick then saves only the model, and who pays is settled as each turn starts.
   */
  static pickedAccount(row: PickerRow, selected: string, query = ''): PickerAccount | undefined {
    // A search that names a usable account ("personal") means that account: the row shows it and a pick runs on it. A
    // spent one still asks first, from its chip.
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean)
    const searched = row.accounts.find(account => usable(account) && terms.some(term => `${account.name} ${account.id}`.toLowerCase().includes(term)))
    if (searched !== undefined) return searched
    return row.accounts.find(account => account.id === selected && pickable(account))
  }

  /**
   * The account that likely pays for this row: the one a person chose, else the usable one with the most left (a measured
   * reading before an unknown one), else none. It is what a row shows, never what a pick saves.
   */
  static accountFor(row: PickerRow, selected: string, query = ''): PickerAccount | undefined {
    const picked = Picker.pickedAccount(row, selected, query)
    if (picked !== undefined) return picked
    return row.accounts.filter(usable).toSorted((left, right) => (right.left ?? -1) - (left.left ?? -1))[0]
  }

  /**
   * The account a row names: one a search names when it can pay (a spent one included, whose pick asks first), else
   * `accountFor`'s. A signed-out or disabled account cannot run the row, so it is never shown as the payer.
   */
  static shownAccount(row: PickerRow, selected: string, query = ''): PickerAccount | undefined {
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean)
    const searched = row.accounts.find(account => pickable(account) && terms.some(term => `${account.name} ${account.id}`.toLowerCase().includes(term)))
    return searched ?? Picker.accountFor(row, selected, query)
  }

  /** The key the next arrow press lands on, wrapping through the available rows. */
  static nextKey(rows: ReadonlyArray<PickerRow>, active: string, delta: number): string {
    const available = rows.filter(row => row.available)
    if (available.length === 0) return ''
    const current = available.findIndex(row => row.key === active)
    const index = current === -1 ? (delta > 0 ? 0 : available.length - 1) : (current + delta + available.length) % available.length
    return available[index]?.key ?? ''
  }

  /** Whether `model` is this row's: its own id, or the exact id an alias row stands for (a thread pinned to it). */
  static names(row: PickerRow, model: string): boolean {
    const ids = row.resolves === '' ? [row.model] : [row.model, row.resolves]
    return ids.some(id => id === model || Picker.runnableId({ ...row, model: id }) === model)
  }

  /**
   * The id a turn names: a CLI's bare id carries its runtime (`codex/gpt-5`), so the route alone says which CLI runs it.
   * An id that already names its provider (OpenCode's `deepseek/flash`) goes as the CLI listed it.
   */
  static runnableId(row: PickerRow): string {
    return row.agentId === '' || row.model.includes('/') ? row.model : `${row.agentId}/${row.model}`
  }

  /**
   * What a pick means for the thread: a CLI's model runs on that CLI; a native model keeps the thread's native agent (a
   * thread on a CLI moves to the installation's native one); the account is the one named, else the one the person chose
   * before (`pickedAccount`), else none. An `account` of `''` is Any account: it takes the thread's choice back out.
   */
  static choiceOf(input: {
    readonly row: PickerRow
    readonly account: string | undefined
    readonly currentAgent: string
    readonly selectedAccount: string
    readonly query: string
    readonly agents: ReadonlyArray<PickerAgent>
  }) {
    const onCli = input.agents.some(agent => agent.id === input.currentAgent && (agent.external === true || agent.harness != null))
    const native = input.agents.find(agent => agent.external !== true && agent.harness == null && agent.isDefault)?.id ?? ''
    const named = input.row.accounts.find(account => account.id === input.account && pickable(account))
    const payer = input.account === '' ? undefined : (named ?? Picker.pickedAccount(input.row, input.selectedAccount, input.query))
    return {
      agentId: input.row.agentId === '' ? (onCli ? native : input.currentAgent) : input.row.agentId,
      model: Picker.runnableId(input.row),
      account: payer?.id ?? '',
      accountName: payer?.name ?? '',
    }
  }
}
