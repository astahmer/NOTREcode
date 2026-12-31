import { Participants } from '@notrecode/kernel/invocation'
import { agentRun, agentsList } from '@notrecode/agent-loop/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Schema } from 'effect'
import {
  AgentBuiltIn,
  AgentDirectoryFailure,
  type AgentDraft,
  AgentHandleTaken,
  AgentModelRequired,
  agentLimits,
  AgentTemplateFailure,
  agentsEnable,
  agentsEvents,
  agentsRemove,
  agentsSave,
  agentsThreads,
  AgentUnknown,
  builtInHandle,
  HarnessModelRequired,
} from './contracts.ts'
import type { AgentsOptions } from './options.ts'
import type { DirectoryStore } from './store.ts'
import { AgentTemplates } from './templates.ts'

/** The loop's setting the directory writes: the agents are configuration, so they export, import and diff like any. */
const agentsSetting = 'agent-loop.agents'

/**
 * The default agent's model: the installation's "Use for new threads" route, which setup seeds with the first usable
 * model. A save here picks the model alone, so the route keeps no account or effort of its own.
 */
const startRouteSetting = 'agent-loop.modelRoute'
const RouteModel = Schema.Struct({ model: Schema.String })

/** A stored definition as configuration holds it: the directory edits its own keys and keeps every other one. */
const StoredAgents = Schema.Array(Schema.Record(Schema.String, Schema.Json))
type StoredAgent = Readonly<Record<string, Schema.Json>>

/**
 * What the directory reads of `config.get` and `config.set` answers. It calls them by id (`invokeEncoded`), as
 * agent-presets does, because the config plugin's package depends on the runtime, which carries this one.
 */
const ConfigLayers = Schema.Struct({
  settings: Schema.Array(Schema.Struct({ layers: Schema.Array(Schema.Struct({ source: Schema.String, value: Schema.Json })) })),
})
const ConfigWritten = Schema.Struct({
  live: Schema.NullOr(Schema.Struct({ failed: Schema.NullOr(Schema.Struct({ message: Schema.String, hint: Schema.String })) })),
})

/** The definition keys the directory owns, with the value an empty or default draft field leaves out of the file. */
const ownedKeys = [
  'name',
  'glyph',
  'tone',
  'description',
  'instructions',
  'model',
  'account',
  'fallbacks',
  'reasoningEffort',
  'preset',
  'harness',
  'enabled',
] as const

type OwnedKey = (typeof ownedKeys)[number]

/** A field's value as the file holds it: `undefined` is the default, which the file leaves out. */
const trimmed = (value: string) => (value.trim() === '' ? undefined : value.trim())
const ownedValue = (draft: AgentDraft, key: OwnedKey): Schema.Json | undefined => {
  switch (key) {
    case 'name':
      return draft.name === undefined ? undefined : trimmed(draft.name)
    case 'glyph':
      return draft.glyph === '' ? undefined : draft.glyph
    case 'description':
      return draft.description === undefined ? undefined : trimmed(draft.description)
    case 'instructions':
      return draft.instructions === undefined || draft.instructions.trim() === '' ? undefined : draft.instructions.trimEnd()
    case 'enabled':
      return draft.enabled === false ? false : undefined
    case 'fallbacks':
      return draft.fallbacks === undefined || draft.fallbacks.length === 0
        ? undefined
        : draft.fallbacks.map(route => {
            const paid = route.account === undefined ? { model: route.model } : { model: route.model, account: route.account }
            const run = route.harness === undefined ? paid : { ...paid, harness: route.harness }
            return route.enabled === false ? { ...run, enabled: false } : run
          })
    case 'account':
    case 'tone':
    case 'model':
    case 'reasoningEffort':
    case 'preset':
    case 'harness':
      return draft[key] ?? undefined
  }
}

/** The stored definition with the fields the draft names set or cleared; every other key, the directory's or not, is kept. */
const withDraft = (stored: StoredAgent, draft: AgentDraft): StoredAgent => {
  const named = ownedKeys.filter(key => Object.hasOwn(draft, key))
  const kept = Object.entries(stored).filter(([key]) => !named.some(owner => owner === key))
  const written = named.flatMap(key => {
    const value = ownedValue(draft, key)
    return value === undefined ? [] : [[key, value] as const]
  })
  return Object.fromEntries([...kept, ...written])
}

/** The definition with `model` set, or left out for `undefined`. */
const withModel = (stored: StoredAgent, model: Schema.Json | undefined): StoredAgent => {
  const kept = Object.entries(stored).filter(([key]) => key !== 'model')
  return Object.fromEntries(model === undefined ? kept : [...kept, ['model', model]])
}

/** The owned keys whose value differs, in form order: what an `edited` line names. */
const changedKeys = (before: StoredAgent, after: StoredAgent): ReadonlyArray<string> =>
  ownedKeys.filter(key => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null))

const failure = (what: string) => (error: { readonly message: string }) =>
  new AgentDirectoryFailure({
    message: `${what} failed: ${error.message}`,
    hint: 'hint' in error && typeof error.hint === 'string' ? error.hint : `Check it with \`notre config get ${agentsSetting}\`, then retry.`,
  })

const unknownAgent = (handle: string, known: ReadonlyArray<string>) =>
  new AgentUnknown({
    handle,
    known,
    message: `no saved agent is called @${handle}`,
    hint: `Use one of ${known.map(id => `@${id}`).join(', ')} (agents.list), or create it with agents.save { create: true }.`,
  })

/**
 * The directory over the loop's configuration and its own history store. Every write is one `config.set` of the whole
 * `agent-loop.agents` list at the installation scope, so the running loop swaps in the new agents as one generation.
 */
export const makeDirectory = (store: DirectoryStore, options: AgentsOptions) => {
  const templates = AgentTemplates.resolve(options)

  /** The draft a template gives: its fields, the first route this install can call as the model, the rest as fallbacks. */
  const fromTemplate = (id: string) =>
    Effect.gen(function* () {
      const listed = yield* templates
      const template = listed.find(entry => entry.id === id)
      if (template === undefined)
        return yield* new AgentTemplateFailure({
          template: id,
          message: `there is no agent template called ${id}`,
          hint: `Use one of ${listed.map(entry => entry.id).join(', ')} (\`notre agents templates\`).`,
        })
      const ready = template.routes.flatMap(route => (route.state === 'ready' && route.model !== null ? [{ model: route.model, account: route.account }] : []))
      const [first, ...rest] = ready
      if (first === undefined)
        return yield* new AgentTemplateFailure({
          template: id,
          message: `none of the ${template.name} template's routes can be called on this install`,
          hint: `Set up one of ${template.routes.map(route => (route.model === null ? `slot ${route.slot}` : route.account === null ? route.model : `${route.model} @ ${route.account}`)).join(', ')}: ${[...new Set(template.routes.map(route => route.reason))].join('; ')}`,
        })

      const draft: Omit<AgentDraft, 'handle'> = {
        name: template.name,
        glyph: template.glyph,
        description: template.description,
        instructions: template.instructions,
        preset: template.preset,
        reasoningEffort: template.reasoningEffort,
        model: first.model,
        account: first.account,
        fallbacks: rest.map(route => (route.account === null ? { model: route.model } : { model: route.model, account: route.account })),
      }
      return draft
    })

  const installationAgents = Effect.gen(function* () {
    const kernel = yield* Kernel
    const read = yield* kernel
      .invokeEncoded('config.get', { key: agentsSetting, project: null })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ConfigLayers)), Effect.mapError(failure('reading agent-loop.agents')))
    const layer = read.settings[0]?.layers.find(entry => entry.source === 'installation')
    return yield* Schema.decodeUnknownEffect(StoredAgents)(layer?.value ?? []).pipe(Effect.mapError(failure('reading agent-loop.agents')))
  })

  /** Every agent id (`taken`) and the loop's own (`native`): an agent a CLI runs (`agent-runtimes`) is not the directory's to edit. */
  const handles = Effect.gen(function* () {
    const kernel = yield* Kernel
    const listed = yield* kernel.invoke(agentsList, {}).pipe(Effect.mapError(failure('agents.list')))

    return { taken: listed.map(agent => agent.id), native: listed.flatMap(agent => (agent.external === true ? [] : [agent.id])) }
  })
  const knownHandles = Effect.map(handles, known => known.native)

  const installationModel = Effect.gen(function* () {
    const kernel = yield* Kernel
    const read = yield* kernel
      .invokeEncoded('config.get', { key: startRouteSetting, project: null })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ConfigLayers)), Effect.mapError(failure(`reading ${startRouteSetting}`)))
    const route = read.settings[0]?.layers.find(entry => entry.source === 'installation')?.value

    return Option.getOrUndefined(Schema.decodeUnknownOption(RouteModel)(route))?.model
  })

  const writeInstallationModel = (model: Schema.Json | undefined) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* (
        typeof model === 'string'
          ? Participants.asPartOf('agents')(
              kernel.invokeEncoded('config.set', { key: startRouteSetting, value: { model, account: null, effort: null }, scope: 'installation' }),
            )
          : Participants.asPartOf('agents')(kernel.invokeEncoded('config.unset', { key: startRouteSetting, scope: 'installation' }))
      ).pipe(Effect.mapError(failure(`saving ${startRouteSetting}`)))
    })

  const write = (agents: ReadonlyArray<StoredAgent>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const result = yield* Participants.asPartOf('agents')(
        kernel.invokeEncoded('config.set', { key: agentsSetting, value: agents, scope: 'installation' }),
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ConfigWritten)), Effect.mapError(failure('saving agent-loop.agents')))
      if (result.live?.failed)
        return yield* new AgentDirectoryFailure({ message: `the agent was saved, but ${result.live.failed.message}`, hint: result.live.failed.hint })
    })

  /** A harness's own model ids, as its catalog was recorded, else as one read of it finds them. */
  const harnessChoices = Effect.fn('harness choices')(function* (harness: string) {
    const kernel = yield* Kernel
    const listed = (readModels: boolean) =>
      kernel.invoke(agentsList, { includeModels: true, readModels }).pipe(
        Effect.map(agents => agents.find(entry => entry.id === harness)?.modelChoices?.map(choice => choice.id) ?? []),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )
    const recorded = yield* listed(false)

    return recorded.length > 0 ? recorded : yield* listed(true)
  })

  /**
   * Owner 2026-12-16 (option b): an agent a harness runs names a model of that harness's own catalog, or its turns would
   * run the CLI's own default. A missing model, or one the catalog does not list, refuses the save.
   */
  const harnessModel = Effect.fn('harness model')(function* (input: {
    readonly handle: string
    readonly harness: string
    readonly model: Schema.Json | undefined
    /** Which of its routes names the harness: `fallback 2`; absent, the agent's own. */
    readonly route?: string
  }) {
    const model = typeof input.model === 'string' ? input.model : null
    const choices = yield* harnessChoices(input.harness)
    const own = `${input.harness}/`
    const bare = model?.startsWith(own) === true ? model.slice(own.length) : model
    if (model !== null && choices.some(choice => choice === model || choice === bare || choice === `${own}${bare ?? ''}`)) return
    const offered =
      choices.length === 0 ? `agents.list { includeModels: true } shows what ${input.harness} offers` : `it offers ${choices.slice(0, 5).join(', ')}`
    return yield* new HarnessModelRequired({
      handle: input.handle,
      harness: input.harness,
      model,
      message:
        model === null
          ? `@${input.handle} runs on ${input.harness} and names no model, so its turns would run the CLI's own default`
          : input.route === undefined
            ? `@${input.handle} runs on ${input.harness}, whose catalog does not list ${model}`
            : `@${input.handle}'s ${input.route} runs on ${input.harness}, whose catalog does not list ${model}`,
      hint: `Pick one of ${input.harness}'s models in @${input.handle}'s model picker (Agents), or save it with --agent.model <id>: ${offered}.`,
    })
  })

  const save = Effect.fn('agent save')(function* (input: typeof agentsSave.input.Type) {
    const agent: AgentDraft = input.from === undefined ? input.agent : { ...(yield* fromTemplate(input.from)), ...input.agent }
    yield* Effect.annotateCurrentSpan({ handle: agent.handle, create: input.create === true, template: input.from ?? '' })
    const known = yield* handles
    if (input.create === true && known.taken.includes(agent.handle))
      return yield* new AgentHandleTaken({
        handle: agent.handle,
        message: `@${agent.handle} is already an agent`,
        hint: `Pick another handle, or edit @${agent.handle} instead (agents.save without create).`,
      })
    if (input.create !== true && !known.native.includes(agent.handle)) return yield* unknownAgent(agent.handle, known.native)
    const stored = yield* installationAgents
    const found = stored.find(entry => entry['id'] === agent.handle) ?? { id: agent.handle }
    // The default agent's model has one home, the installation's `defaultModel` setup picked: a copy in its definition
    // moves there on its next save.
    const ownsModel = agent.handle === builtInHandle
    const before = ownsModel ? withModel(found, found['model'] ?? (yield* installationModel)) : found
    const after = withDraft(before, agent)
    const changed = changedKeys(before, after)
    if ((after['model'] === undefined || after['model'] === null) && after['harness'] === undefined)
      return yield* new AgentModelRequired({
        handle: agent.handle,
        message: `@${agent.handle} names no model, and an agent the native loop runs needs one`,
        hint: `Name one with --agent.model <provider/model> (\`notre models list\` shows the ids), or an agent CLI that runs it.`,
      })
    const harness = after['harness']
    if (typeof harness === 'string') yield* harnessModel({ handle: agent.handle, harness, model: after['model'] })
    yield* Effect.forEach(agent.fallbacks ?? [], (route, index) =>
      route.harness === undefined
        ? Effect.void
        : harnessModel({ handle: agent.handle, harness: route.harness, model: route.model, route: `fallback ${String(index + 1)}` }),
    )
    const definition = ownsModel ? withModel(after, undefined) : after
    const next = stored.some(entry => entry['id'] === agent.handle)
      ? stored.map(entry => (entry['id'] === agent.handle ? definition : entry))
      : [...stored, definition]
    if (ownsModel && (changed.includes('model') || found['model'] !== undefined)) yield* writeInstallationModel(after['model'])
    yield* write(next)
    const at = yield* Clock.currentTimeMillis
    const created = input.create === true
    if (created || changed.length > 0) yield* store.record({ handle: agent.handle, at, kind: created ? 'created' : 'edited', detail: changed.join(', ') })

    return { handle: agent.handle, created, changed }
  })

  const enable = Effect.fn('agent enable')(function* (input: typeof agentsEnable.input.Type) {
    yield* Effect.annotateCurrentSpan({ handle: input.handle, enabled: input.enabled })
    const known = yield* knownHandles
    if (!known.includes(input.handle)) return yield* unknownAgent(input.handle, known)
    const stored = yield* installationAgents
    const before = stored.find(entry => entry['id'] === input.handle) ?? { id: input.handle }
    const kept = Object.entries(before).filter(([key]) => key !== 'enabled')
    const after: StoredAgent = Object.fromEntries(input.enabled ? kept : [...kept, ['enabled', false]])
    const next = stored.some(entry => entry['id'] === input.handle) ? stored.map(entry => (entry['id'] === input.handle ? after : entry)) : [...stored, after]
    yield* write(next)
    const at = yield* Clock.currentTimeMillis
    yield* store.record({ handle: input.handle, at, kind: input.enabled ? 'enabled' : 'disabled', detail: '' })

    return { handle: input.handle, enabled: input.enabled }
  })

  const remove = Effect.fn('agent remove')(function* (input: typeof agentsRemove.input.Type) {
    yield* Effect.annotateCurrentSpan({ handle: input.handle })
    if (input.handle === builtInHandle)
      return yield* new AgentBuiltIn({
        handle: input.handle,
        message: 'the built-in @default agent cannot be removed',
        hint: 'Disable it with its switch (agents.enable { handle: "default", enabled: false }) instead.',
      })
    const stored = yield* installationAgents
    if (!stored.some(entry => entry['id'] === input.handle)) return yield* unknownAgent(input.handle, yield* knownHandles)
    yield* write(stored.filter(entry => entry['id'] !== input.handle))
    yield* store.forget(input.handle)
    const at = yield* Clock.currentTimeMillis
    yield* store.record({ handle: input.handle, at, kind: 'removed', detail: '' })

    return { handle: input.handle, removed: true as const }
  })

  const threads = (input: typeof agentsThreads.input.Type) =>
    Effect.map(store.threads({ handle: input.handle, limit: input.limit ?? agentLimits.threads }), listed => ({ handle: input.handle, ...listed }))

  const events = (input: typeof agentsEvents.input.Type) =>
    Effect.map(store.events({ handle: input.handle, limit: input.limit ?? 50 }), listed => ({ handle: input.handle, events: listed }))

  /** A turn started: the thread joins its agent's list (the agent the call named, else the loop's default). */
  const turnStarted = Effect.fn('agent thread record')(function* (input: typeof agentRun.input.Type) {
    const kernel = yield* Kernel
    const handle = input.agent ?? (yield* kernel.invoke(agentsList, {})).find(agent => agent.isDefault)?.id
    if (handle === undefined) return
    const thread = yield* kernel.invoke(threadsGet, { thread: input.threadId })
    const at = yield* Clock.currentTimeMillis
    yield* store.ranIn({ handle, threadId: input.threadId, title: thread.title.slice(0, 200), at })
  })

  return { save, enable, remove, threads, events, turnStarted, templates }
}
