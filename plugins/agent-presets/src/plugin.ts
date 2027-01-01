import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { Participants, CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { ApprovedChanges, type ChangedSetting, type ChangeRequest } from '@notrecode/runtime-contracts/approved-changes'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { agentPresetsResolve, type PresetResolution, PresetResolveFailed } from '@notrecode/runtime-contracts/tool-policy'
import { Effect, Clock, FileSystem, Option, Path, Schema, type Types } from 'effect'
import { fileFor, loadCatalog, type PresetLocations } from './catalog.ts'
import { PresetChanges, type Reach } from './changes.ts'
import {
  AgentPreset,
  agentPresetsCreate,
  agentPresetsDisable,
  agentPresetsEnable,
  agentPresetsList,
  agentPresetsReach,
  agentPresetsRemove,
  agentPresetsSet,
  agentPresetsShow,
  agentPresetsUpdate,
  operations,
  PresetChoice,
  type PresetEntry,
  PresetModelRequired,
  PresetNotFound,
  PresetWriteFailed,
} from './contracts.ts'
import { agentPresetsExposures } from './exposures.ts'
import { AgentPresetsOptions } from './plugin-options.ts'
import { PresetPolicy } from './policy.ts'
import { PresetTakeBack } from './take-back.ts'

/** The setting a thread's preset and the installation default are stored in, read through `config.resolve`. */
const presetSetting = 'agent-presets.preset'

/** The setting that hides presets: the `agentPresets.disable|enable` operations write it, so it exports with the profile. */
const disabledSetting = 'agent-presets.disabled'

/**
 * How long after a preset file's mtime its stamp may be trusted: an edit landing in the same mtime tick as the read
 * would otherwise hide behind an unchanged timestamp, the "racy git" rule (the instruction cache uses the same window).
 */
const racyWindowMillis = 2_000

const RuntimeWhere = Schema.Struct({
  home: Schema.String,
  project: Schema.NullOr(Schema.String),
  trust: Schema.NullOr(Schema.Struct({ status: Schema.String })),
})
const decodeRuntimeWhere = Schema.decodeUnknownOption(RuntimeWhere)
const decodeChoice = Schema.decodeUnknownOption(PresetChoice)
/** An agent as `agents.list` names it, with the preset its threads run with when they chose none. */
const AgentChoice = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  preset: Schema.optionalKey(Schema.NullOr(Schema.String)),
  isDefault: Schema.optionalKey(Schema.Boolean),
})
const decodeAgents = Schema.decodeUnknownOption(Schema.Array(AgentChoice))
const ThreadsPage = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })), next: Schema.NullOr(Schema.String) })
const decodeThreadsPage = Schema.decodeUnknownEffect(ThreadsPage)
const decodeDisabled = (value: unknown): ReadonlyArray<string> => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
/** The hidden list with one preset hidden or shown. */
const hiddenAfter = (current: ReadonlyArray<string>, id: string, hide: boolean) =>
  hide ? (current.includes(id) ? current : [...current, id]) : current.filter(entry => entry !== id)
const encodePreset = Schema.encodeUnknownEffect(Schema.toCodecJson(AgentPreset))

/** An agent, whether the native loop runs it or a command-line agent calls as an MCP client. */
const byProgram = ({ participant }: Pick<Invocation, 'participant'>) => participant.kind === 'agent' || participant.kind === 'mcp'

const registered = (operationId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(Effect.option(kernel.operation(operationId)), Option.isSome))

/** The home, the project and whether it is trusted, from `runtime.info`; without it (a bare kernel), no file layers. */
const runtimeLocations: Effect.Effect<PresetLocations, never, Kernel> = Effect.gen(function* () {
  if (!(yield* registered('runtime.info'))) return { home: null, project: null, projectTrusted: false } satisfies PresetLocations
  const kernel = yield* Kernel
  const info = decodeRuntimeWhere(yield* kernel.invokeEncoded('runtime.info', {}))

  if (Option.isNone(info)) return { home: null, project: null, projectTrusted: false } satisfies PresetLocations
  return { home: info.value.home, project: info.value.project, projectTrusted: info.value.trust?.status === 'trusted' } satisfies PresetLocations
}).pipe(Effect.orElseSucceed((): PresetLocations => ({ home: null, project: null, projectTrusted: false })))

const notFound = (id: string, presets: ReadonlyArray<{ readonly id: string; readonly active?: string }>) =>
  new PresetNotFound({
    preset: id,
    known: presets.filter(preset => preset.active !== 'disabled').map(preset => preset.id),
    hint: `Use one of ${presets
      .filter(preset => preset.active !== 'disabled')
      .map(preset => preset.id)
      .join(', ')} (notre presets list), or create it with notre presets create.`,
  })

const modelRequired = (id: string) =>
  new PresetModelRequired({
    preset: id,
    message: `preset ${id} names no model, and an agent runs only on a model`,
    hint: `Name one with --model <provider/model> (\`notre models list\` shows the ids).`,
  })

/** What `update` would write: the preset as it resolves now with the given fields changed. */
const updatedPreset = (found: PresetEntry, input: typeof agentPresetsUpdate.input.Type): AgentPreset => {
  const model = input.model === undefined ? found.model : (input.model ?? undefined)
  const budget = input.budget === undefined ? found.budget : (input.budget ?? undefined)
  const tools = input.tools ?? found.tools
  const approvals = input.approvals ?? found.approvals
  const memory = input.memory ?? found.memory
  const tags = input.tags ?? found.tags
  const preset: Types.Mutable<AgentPreset> = {
    id: found.id,
    name: input.name ?? found.name,
    description: input.description ?? found.description,
    instructions: input.instructions ?? found.instructions,
  }
  if (found.icon !== undefined) preset.icon = found.icon
  if (model !== undefined) preset.model = model
  if (tools !== undefined) preset.tools = tools
  if (approvals !== undefined) preset.approvals = approvals
  if (memory !== undefined) preset.memory = memory
  if (budget !== undefined) preset.budget = budget
  if (tags !== undefined) preset.tags = tags

  return preset
}
const updateTarget = (found: PresetEntry, input: typeof agentPresetsUpdate.input.Type) => input.where ?? (found.source === 'project' ? 'project' : 'home')

const writeFailed = (id: string, message: string, hint: string) => new PresetWriteFailed({ preset: id, message, hint })

/** On a thread `inherit` removes its value and `none` stores the opt-out; for the default both remove it. */
const isUnset = (input: { readonly threadId?: string | undefined; readonly preset: string }) =>
  input.preset === 'inherit' || (input.preset === 'none' && input.threadId === undefined)

/** The settings write that stores a choice. */
const bindingWrite = (input: { readonly threadId?: string | undefined; readonly preset: string }) => {
  const where = input.threadId === undefined ? { scope: 'installation' } : { scope: 'thread', thread: input.threadId }
  return isUnset(input)
    ? { operationId: 'config.unset', input: { key: presetSetting, ...where } }
    : { operationId: 'config.set', input: { key: presetSetting, value: input.preset, ...where } }
}

/** One load of every preset layer: where it looked and what it found there. */
type PresetCatalog = { readonly locations: PresetLocations } & Effect.Success<ReturnType<typeof loadCatalog>>

interface Bound {
  readonly id: string | null
  readonly selectedBy: PresetResolution['selectedBy']
}

const clearDefault = 'Or clear the default with notre presets set none.'
/** What a missing preset's refusal offers besides creating it, by who chose it. */
const presetRecovery = {
  thread: 'Or follow the default with notre presets set inherit <thread>, or run without a preset with notre presets set none <thread>.',
  agent: "Or pick another tool preset for the agent in the Agents panel (agents.save), or set the thread's own with notre presets set <id> <thread>.",
  default: clearDefault,
  'opted-out': clearDefault,
  none: clearDefault,
} satisfies Record<PresetResolution['selectedBy'], string>

/** Whose preset a refusal names. */
const presetOwner = { thread: "thread's", agent: "agent's", default: 'default', 'opted-out': 'default', none: 'default' } satisfies Record<
  PresetResolution['selectedBy'],
  string
>

export interface AgentPresetsDependencies {
  /** Where the file layers are; default: `runtime.info` per call (home, project and its trust). */
  readonly locations?: Effect.Effect<PresetLocations, never, Kernel>
  /**
   * The hidden list (`agent-presets.disabled`): default, the config plugin and this plugin's own setting, so
   * `disable`/`enable` reach every call at once. A host without config passes its own (tests do).
   */
  readonly disabled?: Effect.Effect<ReadonlyArray<string>, never, Kernel>
}

/**
 * Agent presets as data (VISION §3.3): named roles with a prompt, a model, a tool policy and limits that only tighten,
 * chosen per thread or as the installation default. The agent loop asks `agentPresets.resolve` at turn start.
 */
export const agentPresetsPlugin = (options: AgentPresetsOptions = {}, dependencies: AgentPresetsDependencies = {}) =>
  definePlugin({
    id: 'agent-presets',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(AgentPresetsOptions)(options)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const locate = dependencies.locations ?? runtimeLocations
      /** Claude Code's home (`~/.claude`, honoring `CLAUDE_CONFIG_DIR`), resolved from the environment once per load. */
      const claudeHomeNow = Effect.gen(function* () {
        const env = yield* InstallationDirectories.environment
        const platform = (env['OS'] ?? '').toLowerCase().includes('windows') ? 'win32' : 'linux'

        return InstallationDirectories.harnessesOf({ env, platform, path }).claude ?? null
      }).pipe(Effect.orElseSucceed(() => null))
      /** Where a change an agent asks for is kept; absent on a bare kernel, where a yes covers the call itself. */
      const changes = Option.getOrUndefined(yield* Effect.serviceOption(ApprovedChanges))
      /** The kept request the yes on this call covers. */
      const allowed = changes?.covered ?? Effect.succeed(undefined)

      /** Makes a change that is a setting: what a yes covers is saved as the person saw it, anything else as the caller asks. */
      const saving = <E, R>(id: string, write: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const request = yield* allowed
          if (changes === undefined || request === undefined) return yield* write
          yield* Effect.mapError(changes.save(request), error => writeFailed(id, error.message, error.hint))
        })
      /** Makes a change that is a file, once when it runs under a yes. */
      const making = <A, E, R>(id: string, change: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const request = yield* allowed
          if (changes === undefined || request === undefined) return yield* change
          return yield* Effect.mapError(changes.once(request, change), error => writeFailed(id, error.message, error.hint))
        })

      /**
       * Writes the hidden list through the config plugin, like `notre config set agent-presets.disabled '<json>'`: one
       * setting at the layer that already sets it (or the profile), so a disabled built-in exports with the profile.
       */
      const writeDisabled = (ids: ReadonlyArray<string>) =>
        saving(
          [...ids].join(', '),
          Effect.gen(function* () {
            if (!(yield* registered('config.set')))
              return yield* writeFailed(
                [...ids].join(', '),
                'config.set is not loaded, so the hidden list cannot be saved',
                'Load the config built-in, or run notre presets disable <id> from notre.',
              )
            const kernel = yield* Kernel
            yield* Participants.asPartOf('agent-presets')(kernel.invokeEncoded('config.set', { key: disabledSetting, value: ids })).pipe(
              Effect.mapError(error =>
                writeFailed(
                  [...ids].join(', '),
                  `saving ${disabledSetting} failed: ${error._tag}`,
                  `Check the setting with notre config get ${disabledSetting}, then retry.`,
                ),
              ),
            )
          }),
        )

      /** The hidden list the `agentPresets.disable|enable` operations write, read afresh: it is config, not a file cache. */
      const hidden = Effect.gen(function* () {
        if (!(yield* registered(configResolve.id))) return settings.disabled ?? []
        const kernel = yield* Kernel
        const resolved = yield* kernel.invoke(configResolve, { key: disabledSetting }).pipe(Effect.orElseSucceed(() => ({ value: undefined })))

        return decodeDisabled(resolved.value)
      })
      const configDisabled = dependencies.disabled ?? hidden

      /** The three strings a catalog depends on: a layer set changes with the project, its trust, or the home. */
      const keyOf = (locations: PresetLocations) => `${locations.home}\u0000${locations.project}\u0000${locations.projectTrusted}`
      /**
       * What a load depends on beside its locations: every preset file under those directories with its mtime and size,
       * and the newest of those times. Reading it costs one listing and one `stat` per preset file, never a decode.
       */
      const stampOf = (directories: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const infos = yield* Effect.forEach(directories, directory =>
            Effect.gen(function* () {
              const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
              const files = [...names]
                .filter(name => name.endsWith('.json') || name.endsWith('.md'))
                .sort()
                .map(name => path.join(directory, name))
              return yield* Effect.forEach(files, file => Effect.map(fs.stat(file).pipe(Effect.option), info => ({ file, info })))
            }),
          )

          const stamps = infos
            .flat()
            .flatMap(({ file, info }) =>
              Option.isNone(info)
                ? []
                : [{ file, mtime: Option.match(info.value.mtime, { onNone: () => 0, onSome: date => date.getTime() }), size: Number(info.value.size) }],
            )
          return {
            stamp: stamps.map(({ file, mtime, size }) => `${file}\u0000${mtime}\u0000${size}`).join('\n'),
            newest: stamps.reduce((newest, entry) => Math.max(newest, entry.mtime), 0),
          }
        })

      /**
       * The catalog reads and decodes every preset file, so one load serves every `resolve`/`list`/`find` of the
       * generation while the files still match the stamp it was read from; a write through this plugin clears it and so
       * does any edit on disk. A load is trusted only when the read landed more than `racyWindowMillis` after the newest
       * preset file, else an edit in the same mtime tick as the read hides behind an unchanged timestamp (the rule the
       * instruction cache applies); an edit a person makes reaches the next call, so a long `notre serve` needs no restart.
       */
      let cached: { readonly key: string; readonly stamp: string; readonly readAt: number; readonly loaded: PresetCatalog } | undefined
      const invalidate = Effect.sync(() => {
        cached = undefined
      })
      const catalog: Effect.Effect<PresetCatalog, never, Kernel> = Effect.gen(function* () {
        const found = yield* locate
        const locations = settings.claudeAgents === true && found.claudeHome === undefined ? { ...found, claudeHome: yield* claudeHomeNow } : found
        // Part of the key: the hidden list is a setting any caller may write, and no file under the stamp holds it.
        const disabled = yield* configDisabled
        const key = `${keyOf(locations)}\u0000${locations.claudeHome ?? ''}\u0000${settings.claudeAgents === true}\u0000${disabled.join(',')}`
        const readAt = yield* Clock.currentTimeMillis
        if (cached !== undefined && cached.key === key) {
          const stamp = yield* stampOf(cached.loaded.directories)
          if (cached.stamp === stamp.stamp && stamp.newest + racyWindowMillis <= cached.readAt) return cached.loaded
        }
        const loaded: PresetCatalog = {
          locations,
          ...(yield* loadCatalog({
            fs,
            path,
            locations,
            config: settings.presets ?? [],
            disabled,
            claudeAgents: settings.claudeAgents === true,
          })),
        }
        cached = { key, stamp: (yield* stampOf(loaded.directories)).stamp, readAt, loaded }

        return loaded
      }).pipe(Effect.withSpan('agent presets load'))

      const find = (id: string) =>
        Effect.flatMap(catalog, loaded => {
          const found = loaded.presets.find(preset => preset.id === id)
          if (found === undefined) return Effect.fail(notFound(id, loaded.presets))
          // A hidden preset is still listed (so it can be enabled again) but never runs: fail closed like a missing one.
          if (found.active === 'disabled')
            return Effect.fail(
              new PresetNotFound({
                preset: id,
                known: loaded.presets.filter(preset => preset.active === 'active').map(preset => preset.id),
                hint: `${id} is disabled: enable it with notre presets enable ${id} (or enable it in the Agents panel's Tool presets tab).`,
              }),
            )
          return Effect.succeed({ found, loaded })
        })

      const visibility = (id: string, disabled: ReadonlyArray<string>, changed: boolean) =>
        Effect.succeed({ id, changed, disabled, active: disabled.includes(id) ? ('disabled' as const) : ('active' as const) })

      /**
       * Hides or shows a preset through the `agent-presets.disabled` setting. An agent asks a person (what a thread may do
       * changes for every thread using it); a preset nothing defines is refused with the ids there are rather than hidden
       * by mistake.
       */
      const setHidden = (input: { readonly id: string; readonly hidden: boolean; readonly confirmed: boolean }) =>
        Effect.gen(function* () {
          const loaded = yield* catalog
          if (!loaded.presets.some(preset => preset.id === input.id)) return yield* Effect.fail(notFound(input.id, loaded.presets))
          const current = yield* hidden
          if (!input.confirmed) return yield* visibility(input.id, current, false)
          const next = hiddenAfter(current, input.id, input.hidden)
          if (next.length === current.length) return yield* visibility(input.id, current, false)
          yield* writeDisabled(next).pipe(Effect.andThen(invalidate))
          return yield* visibility(input.id, next, true)
        })

      /**
       * The preset id a thread runs with: its own setting (`none` opts it out), else the project, profile or installation
       * default (where `none` means no default), else none.
       */
      const binding = (threadId: string | undefined) =>
        Effect.gen(function* () {
          const bindingOf = (value: string | undefined, fromThread: boolean): Bound => {
            if (value === undefined || value === 'inherit') return { id: null, selectedBy: 'none' }
            if (value === 'none') return { id: null, selectedBy: fromThread ? 'opted-out' : 'none' }
            return { id: value, selectedBy: fromThread ? 'thread' : 'default' }
          }
          if (!(yield* registered(configResolve.id))) return bindingOf(settings.preset, false)
          const kernel = yield* Kernel
          const resolved = yield* kernel.invoke(configResolve, threadId === undefined ? { key: presetSetting } : { key: presetSetting, threadId })

          return bindingOf(Option.getOrUndefined(decodeChoice(resolved.value)), resolved.source === 'thread')
        })

      const resolve = (threadId: string | undefined, agentPreset: string | undefined) =>
        Effect.gen(function* () {
          const chosen = yield* binding(threadId).pipe(
            Effect.mapError(
              error =>
                new PresetResolveFailed({
                  preset: '',
                  message: `reading ${presetSetting} failed: ${error.message}`,
                  hint: 'Check the setting with notre config get agent-presets.preset, then retry.',
                }),
            ),
          )
          // The agent's own preset stands in for the default, never for the thread's own choice (a preset or `none`).
          const ownChoice = chosen.selectedBy === 'thread' || chosen.selectedBy === 'opted-out'
          const bound: Bound = agentPreset === undefined || ownChoice ? chosen : { id: agentPreset, selectedBy: 'agent' }
          if (bound.id === null) return { threadId: threadId ?? null, preset: null, selectedBy: bound.selectedBy, source: null } satisfies PresetResolution
          const id = bound.id
          const { found } = yield* find(id).pipe(
            Effect.mapError(
              error =>
                new PresetResolveFailed({
                  preset: id,
                  message: `the ${presetOwner[bound.selectedBy]} agent preset ${id} does not exist`,
                  hint: `${error.hint} ${presetRecovery[bound.selectedBy]}`,
                }),
            ),
          )

          return {
            threadId: threadId ?? null,
            preset: PresetPolicy.overlayOf(found),
            selectedBy: bound.selectedBy,
            source: found.source,
          } satisfies PresetResolution
        }).pipe(Effect.withSpan('agent preset resolve', { attributes: { threadId: threadId ?? null } }))

      const writeFile = (input: { readonly preset: AgentPreset; readonly where: 'home' | 'project'; readonly locations: PresetLocations }) =>
        Effect.gen(function* () {
          const target = fileFor({ path, locations: input.locations, where: input.where, id: input.preset.id })
          if (target === null)
            return yield* writeFailed(
              input.preset.id,
              input.where === 'home' ? 'this runtime has no home directory' : 'this runtime has no project',
              input.where === 'home' ? 'Run it from notre, which knows NOTRECODE_HOME.' : 'Run it inside the project, or write it to the home (where: "home").',
            )
          if (input.where === 'project' && !input.locations.projectTrusted)
            return yield* writeFailed(
              input.preset.id,
              'the project is not trusted, so its presets would not load',
              'Trust it with notre trust grant, or write to the home.',
            )
          const encoded = yield* encodePreset(input.preset).pipe(Effect.orDie)
          yield* fs.makeDirectory(target.directory, { recursive: true }).pipe(
            Effect.andThen(fs.writeFileString(target.file, `${JSON.stringify(encoded, null, 2)}\n`)),
            Effect.mapError(error =>
              writeFailed(input.preset.id, `writing ${target.file} failed: ${error.message}`, 'Check that the directory is writable, then retry.'),
            ),
          )

          return target.file
        })

      const written = (id: string) => Effect.map(find(id), ({ found }) => found)

      /** Writes the setting through the config plugin, like `notre config set agent-presets.preset <id> [--thread]`. */
      const writeBinding = (input: { readonly threadId: string | undefined; readonly preset: string }) =>
        saving(
          input.preset,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            if (!(yield* registered('config.set')))
              return yield* writeFailed(
                input.preset,
                'config.set is not loaded, so the choice cannot be saved',
                'Load the config built-in, or run notre config set agent-presets.preset <id>.',
              )
            const { operationId, input: call } = bindingWrite(input)
            yield* kernel
              .invokeEncoded(operationId, call)
              .pipe(
                Effect.mapError(error =>
                  writeFailed(
                    input.preset,
                    `saving ${presetSetting} failed: ${error._tag}`,
                    'Check the thread id and the config with notre config get agent-presets.preset.',
                  ),
                ),
              )
          }),
        )

      /** The choice as stored: the thread's own one or the default, `undefined` where nothing is chosen. */
      const stored = (threadId: string | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const resolved = yield* kernel.invoke(configResolve, { key: presetSetting, ...(threadId === undefined ? {} : { threadId }) })

          return {
            value: resolved.value,
            own: threadId === undefined || resolved.source === 'thread' ? Option.getOrUndefined(decodeChoice(resolved.value)) : undefined,
          }
        })

      /** Whether the choice already is what the call asks for, so there is nothing to write or to ask. */
      const settled = (input: { readonly threadId?: string | undefined; readonly preset: string }) =>
        Effect.gen(function* () {
          if (!(yield* registered(configResolve.id))) return false
          const { own } = yield* stored(input.threadId)

          return own === undefined ? isUnset(input) : own === input.preset
        })

      const agents = Effect.gen(function* () {
        if (!(yield* registered('agents.list'))) return []
        const kernel = yield* Kernel

        return Option.getOrElse(decodeAgents(yield* kernel.invokeEncoded('agents.list', {})), () => [])
      })

      /** The preset a thread's agent names for threads that chose none, as the loop hands it to `resolve`. */
      const agentPresetOf = (threadId: string, known: ReadonlyArray<typeof AgentChoice.Type>) =>
        Effect.gen(function* () {
          if (!known.some(agent => typeof agent.preset === 'string')) return undefined
          const kernel = yield* Kernel
          const own = yield* kernel.invoke(configResolve, { key: 'agent-loop.agent', threadId }).pipe(
            Effect.map(setting => setting.value),
            Effect.orElseSucceed(() => null),
          )

          return (known.find(agent => agent.id === own) ?? known.find(agent => agent.isDefault === true))?.preset ?? undefined
        })

      /** The preset each unarchived thread here runs with now; `null` when they cannot be read. */
      const bindings = Effect.gen(function* () {
        if (!(yield* registered('threads.list'))) return null
        const kernel = yield* Kernel
        const known = yield* agents
        const bound: Array<Bound> = []
        let cursor: string | null = null
        do {
          const page: typeof ThreadsPage.Type = yield* kernel
            .invokeEncoded('threads.list', { limit: 200, localOnly: true, ...(cursor === null ? {} : { cursor }) })
            .pipe(Effect.flatMap(decodeThreadsPage))
          bound.push(
            ...(yield* Effect.forEach(page.threads, ({ id }) =>
              Effect.gen(function* () {
                const chosen = yield* binding(id)
                const own = chosen.selectedBy === 'thread' || chosen.selectedBy === 'opted-out' ? undefined : yield* agentPresetOf(id, known)
                const effective: Bound = own === undefined ? chosen : { id: own, selectedBy: 'agent' }

                return effective
              }),
            )),
          )
          cursor = page.next
        } while (cursor !== null)

        return bound
      }).pipe(
        Effect.withSpan('agent presets reach'),
        Effect.orElseSucceed(() => null),
      )

      const reachOf = (touched: (bound: Bound) => boolean, id: string | null): Effect.Effect<Reach, never, Kernel> =>
        Effect.gen(function* () {
          const bound = yield* bindings
          const known = yield* agents.pipe(Effect.orElseSucceed(() => []))

          return {
            threads: bound === null ? null : bound.filter(touched).length,
            agents: id === null ? [] : known.filter(agent => agent.preset === id).map(agent => agent.name ?? agent.id),
          }
        })

      /** Whom a preset reaches now; without one, whom the default reaches. */
      const reach = (id: string | undefined) =>
        Effect.gen(function* () {
          const found = yield* reachOf(
            id === undefined ? bound => bound.selectedBy === 'default' || bound.selectedBy === 'none' : bound => bound.id === id,
            id ?? null,
          )

          return { ...found, notes: PresetChanges.reachNotes(found) }
        })
      const notesNow = (id: string | undefined) =>
        Effect.gen(function* () {
          const { notes } = yield* reach(id)

          return { asked: notes, ...(yield* PresetTakeBack.step(agentPresetsReach, id === undefined ? {} : { preset: id })) }
        })

      /** Keeps what an agent asks for, so a yes makes that change alone, and asks a person. */
      const asked = (reason: string, request: ChangeRequest) =>
        changes === undefined ? Effect.succeed(Verdict.ask(reason, request.change)) : Effect.map(changes.open(request), change => Verdict.ask(reason, change))

      /** The preset a thread would run with under `id`; `null`: none. A hidden or missing one fails. */
      const entryOf = (id: string | null): Effect.Effect<PresetEntry | null, PresetNotFound, Kernel> =>
        id === null ? Effect.succeed(null) : Effect.map(find(id), ({ found }) => found)

      const unread = Verdict.deny(
        'what this change does to a preset could not be read, so nothing was changed. Look at it with agentPresets.list, then try again.',
      )

      /** An agent switching presets: a person approves the exact switch, unless it is the choice already. */
      const agentSwitch = (input: typeof agentPresetsSet.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (!byProgram(invocation) || (yield* settled(input))) return Verdict.allow
          const who = `agent ${invocation.participant.id}`
          const fallback = yield* binding(undefined)
          const { value: before, own: earlier } = yield* stored(input.threadId)
          const setting: ChangedSetting = {
            key: presetSetting,
            before,
            ...(isUnset(input) ? {} : { after: input.preset }),
            read: yield* PresetTakeBack.step(configResolve, { key: presetSetting, ...(input.threadId === undefined ? {} : { threadId: input.threadId }) }),
            write: bindingWrite(input),
          }
          const undo = yield* PresetTakeBack.switched({
            key: presetSetting,
            threadId: input.threadId,
            earlier: earlier ?? (input.threadId === undefined ? 'none' : 'inherit'),
          })
          const request = { operationId: agentPresetsSet.id, input, setting, undo }
          if (input.threadId === undefined) {
            const now = yield* entryOf(fallback.id).pipe(Effect.orElseSucceed(() => null))
            const after = yield* entryOf(input.preset === 'none' || input.preset === 'inherit' ? null : input.preset)

            return yield* asked(`${who} wants to change the installation's default agent preset; a person must approve`, {
              ...request,
              change: PresetChanges.switched({
                threadId: null,
                choice: input.preset,
                current: fallback.id,
                now,
                after,
                notes: ['Threads you start later follow it too, unless they choose their own.'],
                notesNow: yield* notesNow(undefined),
              }),
            })
          }
          const own = yield* agentPresetOf(input.threadId, yield* agents)
          const chosen = yield* binding(input.threadId)
          const current = own !== undefined && chosen.selectedBy !== 'thread' && chosen.selectedBy !== 'opted-out' ? own : chosen.id
          const now = yield* entryOf(current).pipe(Effect.orElseSucceed(() => null))
          // What the thread would run with after the switch: its agent's preset or the default for `inherit`, nothing for `none`.
          const after = yield* entryOf(input.preset === 'inherit' ? (own ?? fallback.id) : input.preset === 'none' ? null : input.preset)
          const missing = current !== null && now === null
          const why = missing
            ? `replaces the preset ${current}, which is hidden or gone`
            : PresetPolicy.loosening(now === null ? null : PresetPolicy.overlayOf(now), after === null ? null : PresetPolicy.overlayOf(after))

          return yield* asked(
            `${who} wants to switch this thread to preset ${input.preset}${why === undefined ? '' : `, which ${why}`}; a person must approve`,
            {
              ...request,
              change: PresetChanges.switched({
                threadId: input.threadId,
                choice: input.preset,
                current,
                now,
                after,
                notes: [
                  ...(missing ? [`The thread is set to "${current}" now, which is hidden or gone, so its turns stop.`] : []),
                  ...(invocation.scope?.['thread'] === input.threadId ? [] : [`This is not the thread that asks: thread ${input.threadId}.`]),
                  'Counts from the next turn on.',
                ],
              }),
            },
          )
        }).pipe(Effect.catchCause(() => Effect.succeed(unread)))

      type Described = Pick<ChangeRequest, 'change' | 'setting' | 'undo'>
      /** An agent changing what a preset is: a person approves the exact change. `null`: the call changes nothing. */
      const agentsAsk = <R>(call: {
        readonly what: string
        readonly operationId: string
        readonly input: unknown
        /** A string says why nobody is asked: the call is refused. */
        readonly describe: Effect.Effect<Described | string | null, unknown, R>
      }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (!byProgram(invocation)) return Verdict.allow
          const described = yield* call.describe

          if (described === null) return Verdict.allow
          if (typeof described === 'string') return Verdict.deny(described)
          return yield* asked(`agent ${invocation.participant.id} wants to ${call.what}; presets decide what agents may do, so a person must approve`, {
            operationId: call.operationId,
            input: call.input,
            ...described,
          })
        }).pipe(Effect.catchCause(() => Effect.succeed(unread)))

      const placeOf = (where: 'home' | 'project', id: string, locations: PresetLocations) => fileFor({ path, locations, where, id })?.file

      const createChange = (input: typeof agentPresetsCreate.input.Type) =>
        Effect.gen(function* () {
          const loaded = yield* catalog
          const { id } = input.preset
          const where = input.where ?? 'home'
          const now = loaded.presets.find(preset => preset.id === id) ?? null
          const place = placeOf(where, id, loaded.locations)

          return {
            change: PresetChanges.edited({ verb: 'create', id, now, after: input.preset, place, notesNow: yield* notesNow(id) }),
            undo: yield* PresetTakeBack.written({ id, where, now }),
          }
        })

      const updateChange = (input: typeof agentPresetsUpdate.input.Type) =>
        Effect.gen(function* () {
          const { found, loaded } = yield* find(input.id)
          const after = updatedPreset(found, input)
          if (after.model !== found.model)
            return `only a person picks the model of a preset. Leave \`model\` out to ask for the rest, or ask the person to run \`notre presets update ${input.id} --model <provider/model>\`.`
          const where = updateTarget(found, input)
          const place = placeOf(where, input.id, loaded.locations)

          return {
            change: PresetChanges.edited({ verb: 'update', id: input.id, now: found, after, place, notesNow: yield* notesNow(input.id) }),
            undo: yield* PresetTakeBack.updated({ found, where }),
          }
        })

      const removeChange = (input: typeof agentPresetsRemove.input.Type) =>
        Effect.gen(function* () {
          if (input.confirm !== true) return null
          const loaded = yield* catalog
          const now = loaded.presets.find(preset => preset.id === input.id)
          // Nothing to delete: the operation itself says so.
          if (now === undefined || now.file === null) return null
          const { presets } = yield* loadCatalog({
            fs,
            path,
            locations: now.source === 'home' ? { ...loaded.locations, home: null } : { ...loaded.locations, project: null },
            config: settings.presets ?? [],
            disabled: yield* configDisabled,
            claudeAgents: settings.claudeAgents === true,
          })
          const after = presets.find(preset => preset.id === input.id) ?? null

          return {
            change: PresetChanges.edited({ verb: 'remove', id: input.id, now, after, place: now.file, notesNow: yield* notesNow(input.id) }),
            undo: yield* PresetTakeBack.removed({ preset: updatedPreset(now, { id: now.id }), where: now.source === 'project' ? 'project' : 'home' }),
          }
        })

      const visibilityChange = (input: { readonly id: string }, verb: 'disable' | 'enable') =>
        Effect.gen(function* () {
          const now = (yield* catalog).presets.find(preset => preset.id === input.id)
          if (now === undefined || (now.active === 'disabled') === (verb === 'disable')) return null
          const read = yield* PresetTakeBack.step(configResolve, { key: disabledSetting })
          const { value: before } = yield* Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(configResolve, { key: disabledSetting }))
          const after = hiddenAfter(decodeDisabled(before), input.id, verb === 'disable')

          return {
            change: PresetChanges.edited({ verb, id: input.id, now, after: now, notesNow: yield* notesNow(input.id) }),
            setting: { key: disabledSetting, before, after, read, write: { operationId: 'config.set', input: { key: disabledSetting, value: after } } },
            undo: yield* verb === 'disable' ? PresetTakeBack.hidden(input.id) : PresetTakeBack.unhidden(input.id),
          }
        })

      const ui =
        settings.picker === false
          ? []
          : [
              contributeUi({
                plugin: 'agent-presets',
                entries: [
                  {
                    _tag: 'SlotItem',
                    plugin: 'agent-presets',
                    slot: 'thread.composer.start',
                    id: 'agent-presets.picker',
                    title: 'Tools for this thread',
                    after: ['core:attach'],
                    source: { _tag: 'Island', module: '@notrecode/agent-presets/ui/tools' },
                  },
                ],
              }),
            ]

      return [
        contribute(agentPresetsList).impl({
          name: 'files',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const loaded = yield* catalog
              const bound = yield* binding(undefined).pipe(Effect.orElseSucceed(() => ({ id: null })))

              const tag = input.tag
              return {
                presets: tag === undefined ? loaded.presets : loaded.presets.filter(preset => preset.tags?.includes(tag) === true),
                skipped: loaded.skipped,
                default: bound.id,
              }
            }),
        }),
        contribute(agentPresetsShow).impl({ name: 'files', strength: 'default', run: input => written(input.id) }),
        contribute(agentPresetsReach).impl({ name: 'threads', strength: 'default', run: input => reach(input.preset) }),
        contribute(agentPresetsResolve).impl({ name: 'files', strength: 'default', run: input => resolve(input.threadId, input.agentPreset) }),
        contribute(agentPresetsCreate).impl({
          name: 'files',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const loaded = yield* catalog
              const where = input.where ?? 'home'
              const existing = loaded.presets.find(preset => preset.id === input.preset.id)
              if (existing !== undefined && (existing.source === where || existing.shadows.includes(where)))
                return yield* writeFailed(
                  input.preset.id,
                  `${where} already has a preset ${input.preset.id}`,
                  `Change it with notre presets update ${input.preset.id}.`,
                )
              if (input.preset.model === undefined) return yield* modelRequired(input.preset.id)
              yield* making(input.preset.id, writeFile({ preset: input.preset, where, locations: loaded.locations }).pipe(Effect.tap(invalidate)))
              yield* invalidate
              return yield* written(input.preset.id)
            }),
        }),
        contribute(agentPresetsUpdate).impl({
          name: 'files',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const { found, loaded } = yield* find(input.id)
              const preset = updatedPreset(found, input)
              if (preset.model === undefined) return yield* modelRequired(input.id)
              const where = updateTarget(found, input)
              yield* making(input.id, writeFile({ preset, where, locations: loaded.locations }).pipe(Effect.tap(invalidate)))
              yield* invalidate
              return yield* written(input.id)
            }),
        }),
        contribute(agentPresetsRemove).impl({
          name: 'files',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const { found } = yield* find(input.id)
              if (found.file === null)
                return yield* writeFailed(
                  input.id,
                  `${input.id} is a ${found.source} preset, which has no file to remove`,
                  found.source === 'config'
                    ? `Remove it from plugins.builtin.agent-presets.config.presets, or hide it with notre presets disable ${input.id}.`
                    : `A built-in preset cannot be removed: hide it with notre presets disable ${input.id}.`,
                )
              const file = found.file
              const now = found.shadows[0] ?? null
              // Rule 17: without the opt-in nothing is deleted, and the caller reads what the removal would do.
              if (input.confirm !== true) return { id: input.id, confirmed: false, file, now }
              yield* making(
                input.id,
                fs.remove(file).pipe(
                  Effect.mapError(error => writeFailed(input.id, `removing ${file} failed: ${error.message}`, 'Check that the file is writable, then retry.')),
                  Effect.tap(invalidate),
                ),
              )
              yield* invalidate
              const after = yield* catalog

              return { id: input.id, confirmed: true, file, now: after.presets.find(preset => preset.id === input.id)?.source ?? null }
            }),
        }),
        contribute(agentPresetsDisable).impl({
          name: 'setting',
          strength: 'default',
          run: input => setHidden({ id: input.id, hidden: true, confirmed: input.confirm === true }),
        }),
        contribute(agentPresetsEnable).impl({
          name: 'setting',
          strength: 'default',
          run: input => setHidden({ id: input.id, hidden: false, confirmed: true }),
        }),
        contribute(agentPresetsSet).admit({ name: 'agents-ask', guard: agentSwitch }),
        contribute(agentPresetsCreate).admit({
          name: 'agents-ask',
          guard: input => agentsAsk({ what: `create preset ${input.preset.id}`, operationId: agentPresetsCreate.id, input, describe: createChange(input) }),
        }),
        contribute(agentPresetsUpdate).admit({
          name: 'agents-ask',
          guard: input => agentsAsk({ what: `change preset ${input.id}`, operationId: agentPresetsUpdate.id, input, describe: updateChange(input) }),
        }),
        contribute(agentPresetsRemove).admit({
          name: 'agents-ask',
          guard: input => agentsAsk({ what: `remove preset ${input.id}`, operationId: agentPresetsRemove.id, input, describe: removeChange(input) }),
        }),
        contribute(agentPresetsDisable).admit({
          name: 'agents-ask',
          guard: input =>
            agentsAsk({
              what: `disable preset ${input.id}`,
              operationId: agentPresetsDisable.id,
              input,
              describe: input.confirm === true ? visibilityChange(input, 'disable') : Effect.succeed(null),
            }),
        }),
        contribute(agentPresetsEnable).admit({
          name: 'agents-ask',
          guard: input =>
            agentsAsk({ what: `enable preset ${input.id}`, operationId: agentPresetsEnable.id, input, describe: visibilityChange(input, 'enable') }),
        }),
        contribute(agentPresetsSet).impl({
          name: 'config',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if (input.preset !== 'none' && input.preset !== 'inherit') yield* find(input.preset)
              const previous = yield* binding(input.threadId).pipe(Effect.orElseSucceed((): Bound => ({ id: null, selectedBy: 'none' })))
              // An agent asking for the choice that already holds was asked nothing, so nothing is written either.
              const same = byProgram(yield* CurrentInvocation) && (yield* settled(input).pipe(Effect.orElseSucceed(() => false)))
              if (!same) yield* writeBinding({ threadId: input.threadId, preset: input.preset })
              const scope = input.threadId === undefined ? ('installation' as const) : ('thread' as const)
              yield* invalidate

              return {
                threadId: input.threadId ?? null,
                preset: input.preset,
                previous: previous.id ?? (previous.selectedBy === 'opted-out' ? 'none' : null),
                scope,
              }
            }),
        }),
        whenLoaded(exposeTools({ name: 'agent-presets', entries: agentPresetsExposures })),
        ...ui,
      ]
    }),
  })
