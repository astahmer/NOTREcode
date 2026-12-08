import { Schema } from 'effect'
import type { PickerRow } from './picker.ts'

/*
 * The picker's Default (what new threads start on). Only the picker's lazy component draws and saves it, so it lives
 * apart from `picker.ts`, which the shell loads with the page: keeping it on the `Picker` class put it in the first load.
 */

type Json = typeof Schema.Json.Type

/** The installation settings the picker's Default reads, as `config.get` answers them. */
export const PickerDefaults = Schema.Struct({
  /** `agent-loop.defaultAgent`: the agent a new thread starts on (`default`, the native loop, when unset). */
  agent: Schema.String,
  /** `agent-loop.defaultModel`: the native loop's model, `''` when unset. */
  model: Schema.String,
  /** `agent-runtimes.models`: the model each CLI runs when nothing names one, as that CLI spells it. */
  cliModels: Schema.Record(Schema.String, Schema.String),
  /** `agent-loop.agents` as stored: an entry with a CLI's id and a model pins that CLI's model over `cliModels`. */
  agents: Schema.Array(Schema.Json),
})
export type PickerDefaults = typeof PickerDefaults.Type

export const pickerDefaultsInitial: PickerDefaults = { agent: 'default', model: '', cliModels: {}, agents: [] }

/** One write the Default makes, in order: a setting set to a value, or removed so it inherits again. */
export type DefaultWrite = { readonly _tag: 'Set'; readonly key: string; readonly value: Json } | { readonly _tag: 'Unset'; readonly key: string }

type JsonObject = { readonly [key: string]: Json }
const isJsonObject = (value: Json): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)
const asObject = (value: Json): JsonObject | undefined => (isJsonObject(value) ? value : undefined)

/** The model a saved `agent-loop.agents` entry with this id pins, `undefined` when none does. */
const pinnedModel = (defaults: PickerDefaults, agentId: string): string | undefined => {
  for (const entry of defaults.agents) {
    const object = asObject(entry)
    if (object?.['id'] === agentId && typeof object['model'] === 'string') return object['model']
  }
  return undefined
}

/** Whether a row is what a new thread starts on: its agent is the default, on this row's model. */
const isDefault = (row: PickerRow, defaults: PickerDefaults): boolean => {
  if (row.agentId === '') return defaults.agent === 'default' && defaults.model === row.model
  if (defaults.agent !== row.agentId) return false
  const pinned = pinnedModel(defaults, row.agentId)
  if (row.kind === 'agent') return row.model !== '' || (pinned === undefined && defaults.cliModels[row.agentId] === undefined)
  return pinned === undefined ? defaults.cliModels[row.agentId] === row.label : pinned === row.model
}

/**
 * The writes that make a row what new threads start on, model before agent. A native model is the native loop's
 * `agent-loop.defaultModel`. A CLI's model is `agent-runtimes.models.<agent>` (the CLI's own spelling), or the model of the
 * saved agent entry that pins it, since that entry wins; a CLI agent's own row clears its kept model. Every one then makes
 * its agent `agent-loop.defaultAgent`.
 */
const writes = (row: PickerRow, defaults: PickerDefaults): ReadonlyArray<DefaultWrite> => {
  const agent = (id: string): DefaultWrite => ({ _tag: 'Set', key: 'agent-loop.defaultAgent', value: id })
  if (row.agentId === '') return [{ _tag: 'Set', key: 'agent-loop.defaultModel', value: row.model }, agent('default')]
  const { [row.agentId]: _kept, ...otherCliModels } = defaults.cliModels
  if (row.kind === 'agent') {
    if (row.model !== '' || _kept === undefined) return [agent(row.agentId)]
    const cleared: DefaultWrite =
      Object.keys(otherCliModels).length === 0
        ? { _tag: 'Unset', key: 'agent-runtimes.models' }
        : { _tag: 'Set', key: 'agent-runtimes.models', value: otherCliModels }
    return [cleared, agent(row.agentId)]
  }
  if (pinnedModel(defaults, row.agentId) !== undefined) {
    const agents = defaults.agents.map(entry => {
      const object = asObject(entry)
      return object?.['id'] === row.agentId ? { ...object, model: row.model } : entry
    })
    return [{ _tag: 'Set', key: 'agent-loop.agents', value: agents }, agent(row.agentId)]
  }
  return [{ _tag: 'Set', key: 'agent-runtimes.models', value: { ...otherCliModels, [row.agentId]: row.label } }, agent(row.agentId)]
}

/** Whether a row is the Default, and the writes that make it so. */
export class PickerDefault {
  static readonly isDefault = isDefault
  static readonly writes = writes
}
