import { AgentInfo } from '@maocode/agent-loop/contracts'
import { ModelInfo } from '@maocode/models/contracts'
import { Schema } from 'effect'

/** The picker's state, owned by the shell: the catalog it lists, the query, and the highlighted row. */
export const PickerState = Schema.Struct({
  open: Schema.Boolean,
  query: Schema.String,
  /** The row the keys highlight; empty means the first available one. */
  active: Schema.String,
  agents: Schema.Array(AgentInfo),
  models: Schema.Array(ModelInfo),
  loading: Schema.Boolean,
  error: Schema.String,
})
export type PickerState = typeof PickerState.Type

export const pickerInitial: PickerState = { open: false, query: '', active: '', agents: [], models: [], loading: false, error: '' }

/**
 * The picker opened or closed, keeping the last catalog it read: every open reads the catalog again (`agents.list
 * { includeModels }` asks each stale CLI profile, up to its 5 s timeout), and until it answers the rows from the last
 * open show at once instead of an empty "Loading…" list that reads as a frozen page (owner round 13, r13-img4).
 */
export const pickerOpened = (state: PickerState): PickerState => ({ ...pickerInitial, open: true, loading: true, agents: state.agents, models: state.models })

export const pickerClosed = (state: PickerState): PickerState => ({ ...pickerInitial, agents: state.agents, models: state.models })

export interface PickerRow {
  readonly key: string
  readonly kind: 'agent' | 'model'
  readonly label: string
  readonly description: string
  readonly agentId: string
  readonly model: string
  readonly available: boolean
  /** Who serves it: the provider of a native model, `''` for a CLI's. */
  readonly provider: string
  /** The AI accounts whose login runs it (a CLI's catalog names them); empty for a native model. */
  readonly accounts: ReadonlyArray<string>
}

/** An account as the picker's groups name it: `provider` is an API key's, null for a CLI login. */
export interface PickerGroupAccount {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly provider: string | null
}

export interface PickerGroup {
  readonly key: string
  readonly title: string
  readonly rows: ReadonlyArray<PickerRow>
}

/** The CLIs an account kind signs in, as people name them. */
const clis = new Map([
  ['claude-code', { kind: 'claude', name: 'Claude Code' }],
  ['codex', { kind: 'codex', name: 'Codex' }],
  ['opencode', { kind: 'opencode', name: 'OpenCode' }],
  ['copilot', { kind: 'copilot', name: 'GitHub Copilot' }],
  ['vibe', { kind: 'vibe', name: 'Mistral Vibe' }],
])

/**
 * The id `agent.run` takes for a model an agent's CLI listed: `<agent>/<id>` (`codex/gpt-6-sol`), the shape a run's model
 * must have and the runtime strips again before `--model`; an id that already names its provider (OpenCode's
 * `opencode-go/kimi-k3`) is the CLI's own and goes as is.
 */
const runnableId = (agent: string, id: string) => (id.includes('/') ? id : `${agent}/${id}`)

/** The agent or model a picked row means for the current thread: an agent keeps its own model, a model row keeps the agent. */
export interface PickedChoice {
  readonly agentId: string
  readonly model: string
}

/** Agent and model rows, their keyboard order, and what a picked row means for a thread. */
export class Picker {
  static readonly runnableId = runnableId

  /**
   * The rows a person can pick, as DSH lists them (owner round 4): an agent only with a model configured for it (its
   * \"default model\" is not a choice), then the models an account can run; a model no signed-in, enabled account
   * serves is left out. Each is filtered by the query.
   */
  static rows(input: {
    readonly agents: ReadonlyArray<AgentInfo>
    readonly models: ReadonlyArray<ModelInfo>
    readonly query: string
  }): ReadonlyArray<PickerRow> {
    const terms = input.query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(term => term !== '')
    // The search reads the words a row draws (`picker-component.ts`: its label, then its description), so a query can
    // name an agent and its model. Every term must land somewhere.
    const matches = (row: PickerRow) => {
      const shown = `${row.label} ${row.description}`.toLowerCase()
      return terms.every(term => shown.includes(term))
    }
    const agents = input.agents.flatMap((agent): ReadonlyArray<PickerRow> =>
      agent.model === null
        ? // A CLI starts on its own default model (owner round 37): its row needs no catalog read.
          agent.external === true
          ? [
              {
                key: `agent:${agent.id}`,
                kind: 'agent',
                label: agent.id,
                description: 'its own default model',
                agentId: agent.id,
                model: '',
                available: agent.available ?? true,
                provider: '',
                accounts: [...new Set((agent.modelChoices ?? []).flatMap(choice => choice.accounts))],
              },
            ]
          : []
        : [
            {
              key: `agent:${agent.id}`,
              kind: 'agent',
              label: agent.id,
              description: agent.model,
              agentId: agent.id,
              model: agent.model,
              available: true,
              provider: '',
              accounts: [...new Set((agent.modelChoices ?? []).flatMap(choice => choice.accounts))],
            },
          ],
    )
    // An external agent's own catalog: each id is a pair with the runtime that serves it, so the row keeps that agent
    // (`choiceOfRow`) instead of landing a CLI's model on whatever agent the thread happens to run.
    const choices = input.agents.flatMap(agent =>
      (agent.modelChoices ?? []).map((choice): PickerRow => ({
        key: `choice:${agent.id}:${choice.id}`,
        kind: 'model',
        label: choice.id,
        description: `${agent.id} · ${choice.source === 'discovered' ? 'from the CLI' : 'configured'}`,
        agentId: agent.id,
        model: runnableId(agent.id, choice.id),
        available: choice.available,
        provider: '',
        accounts: choice.accounts,
      })),
    )
    const models = input.models.map((model): PickerRow => ({
      key: `model:${model.id}`,
      kind: 'model',
      label: model.id,
      description: model.provider,
      agentId: '',
      model: model.id,
      available: model.available,
      provider: model.provider,
      accounts: [],
    }))
    const runnable = (row: PickerRow) => row.available && matches(row)
    return [...agents.filter(runnable), ...choices.filter(runnable), ...models.filter(runnable)]
  }

  /**
   * The rows by the account that runs them (owner round 37, council 2/2): a CLI's rows under its subscription ("Work ·
   * Claude Code subscription"), a native model under its provider's accounts, titled with their names alone ("OpenCode Go
   * Mathias"): the name already says the product, and how a key signs in is no access type (owner round 51). Groups keep the order their first row had.
   */
  static groups(input: { readonly rows: ReadonlyArray<PickerRow>; readonly accounts: ReadonlyArray<PickerGroupAccount> }): ReadonlyArray<PickerGroup> {
    const groups = new Map<string, { title: string; rows: Array<PickerRow> }>()
    const titled = (names: ReadonlyArray<string>, access: string) => (names.length === 0 ? access : `${names.join(', ')} · ${access}`)
    const titleOf = (row: PickerRow): readonly [string, string] => {
      if (row.agentId !== '' && row.provider === '' && (row.kind === 'model' || row.model === '')) {
        const cli = clis.get(row.agentId)
        const names = input.accounts.filter(account => account.kind === cli?.kind).map(account => account.name)
        return [`agent:${row.agentId}`, titled(names, cli === undefined ? row.agentId : `${cli.name} subscription`)]
      }
      const provider = row.provider === '' ? row.model.slice(0, Math.max(0, row.model.indexOf('/'))) : row.provider
      const names = input.accounts.filter(account => account.kind === 'api' && account.provider === provider).map(account => account.name)
      return [`provider:${provider}`, names.length === 0 ? provider : names.join(', ')]
    }
    for (const row of input.rows) {
      const [key, title] = titleOf(row)
      const group = groups.get(key) ?? { title, rows: [] }
      group.rows.push(row)
      groups.set(key, group)
    }
    return [...groups].map(([key, group]) => ({ key, title: group.title, rows: group.rows }))
  }

  /** The key the next arrow press lands on, wrapping through the available rows. */
  static nextKey(rows: ReadonlyArray<PickerRow>, active: string, delta: number): string {
    const available = rows.filter(row => row.available)
    if (available.length === 0) return ''
    const current = available.findIndex(row => row.key === active)
    const index = current === -1 ? (delta > 0 ? 0 : available.length - 1) : (current + delta + available.length) % available.length
    return available[index]?.key ?? ''
  }

  /**
   * The choice a picked row means. An agent row is that agent and its own model; a row from an agent's catalog is that
   * agent AND that model, because only the CLI that listed the id can run it; a native model row keeps the agent the
   * thread already runs with when the native loop runs it, and otherwise moves to the native default agent: a CLI
   * (Claude Code, Codex…) cannot run `opencode-go/…`, and keeping it failed every such turn at once (owner, 2026-12-07).
   */
  static choiceOfRow(row: PickerRow, currentAgent: string, agents: ReadonlyArray<AgentInfo> = []): PickedChoice {
    if (row.kind === 'agent') return { agentId: row.agentId, model: row.model }
    if (row.agentId !== '') return { agentId: row.agentId, model: row.model }
    const external = (id: string) => agents.some(agent => agent.id === id && (agent.external === true || (agent.harness ?? null) !== null))
    if (!external(currentAgent)) return { agentId: currentAgent, model: row.model }
    const native = agents.filter(agent => !external(agent.id))
    const fallback = native.find(agent => agent.isDefault) ?? native.find(agent => agent.id === 'default') ?? native[0]
    return { agentId: fallback?.id ?? 'default', model: row.model }
  }
}
