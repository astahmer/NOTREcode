import type { ChangeStep, ChangeUndo } from '@notrecode/runtime-contracts/approved-changes'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, Schema } from 'effect'
import {
  type AgentPreset,
  agentPresetsCreate,
  agentPresetsDisable,
  agentPresetsEnable,
  agentPresetsRemove,
  agentPresetsSet,
  agentPresetsShow,
  agentPresetsUpdate,
  type PresetEntry,
} from './contracts.ts'

/** A call as it is kept: its operation and its input as JSON. */
const step = <Input extends Schema.Codec<unknown, unknown>>(operation: { readonly id: string; readonly input: Input }, input: Input['Type']) =>
  Effect.map(Effect.orDie(Schema.encodeUnknownEffect(Schema.toCodecJson(operation.input))(input)), (encoded): ChangeStep => ({
    operationId: operation.id,
    input: encoded,
  }))

const undo = (read: Effect.Effect<ChangeStep>, ...steps: ReadonlyArray<Effect.Effect<ChangeStep>>): Effect.Effect<ChangeUndo> =>
  Effect.all({ read, steps: Effect.all(steps) })

const shown = (id: string) => step(agentPresetsShow, { id })

/** The choice that held before: a thread's own one, or the default's. */
const switched = (options: { readonly key: string; readonly threadId: string | undefined; readonly earlier: string }) => {
  const thread = options.threadId === undefined ? {} : { threadId: options.threadId }
  const back = undo(step(configResolve, { key: options.key, ...thread }), step(agentPresetsSet, { ...thread, preset: options.earlier }))
  return Effect.map(back, each => ({ ...each, onlyThread: options.threadId }))
}

/**
 * Deletes the file the change wrote. A home file written while the project has a preset of that id stays out of use, and
 * `remove` would delete the project's one: that change is not put back from here.
 */
const written = (options: { readonly id: string; readonly where: 'home' | 'project'; readonly now: PresetEntry | null }) =>
  options.where === 'home' && options.now?.source === 'project'
    ? undo(shown(options.id))
    : undo(shown(options.id), step(agentPresetsRemove, { id: options.id, confirm: true }))

const updated = (options: { readonly found: PresetEntry; readonly where: 'home' | 'project' }) => {
  const { found, where } = options
  if (found.source !== where) return written({ id: found.id, where, now: found })

  return undo(
    shown(found.id),
    step(agentPresetsUpdate, {
      id: found.id,
      name: found.name,
      description: found.description,
      instructions: found.instructions,
      model: found.model ?? null,
      tools: found.tools ?? 'inherit',
      approvals: found.approvals ?? 'inherit',
      memory: found.memory ?? 'shared',
      budget: found.budget ?? null,
      tags: found.tags ?? [],
      where,
    }),
  )
}

const removed = (options: { readonly preset: AgentPreset; readonly where: 'home' | 'project' }) =>
  undo(shown(options.preset.id), step(agentPresetsCreate, options))

const hidden = (id: string) => undo(shown(id), step(agentPresetsEnable, { id }))
const unhidden = (id: string) => undo(shown(id), step(agentPresetsDisable, { id, confirm: true }))

/** What puts a preset change back, as the calls a person makes for it. */
export class PresetTakeBack {
  static readonly step = step
  static readonly switched = switched
  static readonly written = written
  static readonly updated = updated
  static readonly removed = removed
  static readonly hidden = hidden
  static readonly unhidden = unhidden
}
