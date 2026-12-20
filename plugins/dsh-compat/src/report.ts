import { Option } from 'effect'
import type { DshReport, DshState, MappedRow, SkippedRow } from './contracts.ts'
import type { RunnerReport } from './describe.ts'
import { DshNaming } from './naming.ts'
import type { DshPackage } from './package.ts'
import { Schemastery } from './schemastery.ts'

/** Where a Cordis service notrecode does not provide lives in NOTREcode, for the recovery hint. */
interface ServiceEquivalents {
  readonly [service: string]: string
}

const serviceEquivalents: ServiceEquivalents = {
  fs: 'tools-core fs.* operations',
  workingDirectory: 'the thread workspace (workspace)',
  sessions: 'threads and agent-loop operations',
  sessionProjections: 'threads queries',
  sessionQuery: 'threads.search',
  sessionController: 'agent.run / agent.steer',
  sessionPersistence: 'threads storage',
  subprocess: 'shell.run (tools-core) or processes.*',
  storageDomain: 'a plugin-owned SQLite table (@notrecode/storage-sqlite)',
  storage: '@notrecode/storage',
  webServer: 'transport (HTTP routes are a transport plugin)',
  llm: 'models.invoke',
  agents: 'agent-loop operations',
  goals: 'goals.*',
  attachments: 'artifacts.*',
  credentials: 'secrets (secret:ALIAS)',
  web: 'web.fetch / web.search',
  subagents: 'agent.delegate',
  userQuestions: 'inbox questions',
  workspaceRegistry: 'workspace',
  configEditor: 'config.* operations',
}

/** Names the dshx runtime asks Cordis for itself (its Inspect bridge), not the plugin. */
const runtimeServices = new Set(['Service', 'Event', 'cordisInspect', 'loader', 'reflect', 'registry', 'events', 'logger', 'timer'])

const serviceRow = (name: string, required: boolean): SkippedRow => ({
  kind: 'service',
  name,
  reason: `${required ? 'required' : 'optional'} Cordis service notrecode does not provide${
    serviceEquivalents[name] === undefined ? '' : `; the NOTREcode equivalent is ${serviceEquivalents[name]}`
  }${required ? '' : ': the features that need it stay off'}`,
})

export interface ReportInput {
  readonly pkg: DshPackage
  readonly runner: Option.Option<RunnerReport>
  /** Why nothing could run (no Host module, no Cordis), when the runner never started. */
  readonly unrunnable: Option.Option<string>
  readonly entry: string | null
  readonly guardOperations: ReadonlyArray<string>
  readonly forwardEvents: boolean
  readonly profile: Option.Option<{
    readonly source: string
    readonly id: string
    readonly enabled: boolean
    readonly keys: ReadonlyArray<string>
    readonly secretKeys: ReadonlyArray<string>
    readonly dynamicKeys: ReadonlyArray<string>
  }>
}

const clientRow = (pkg: DshPackage): ReadonlyArray<SkippedRow> =>
  Option.toArray(
    Option.map(pkg.client, (file): SkippedRow => ({
      kind: 'client',
      name: file.slice(pkg.root.length + 1),
      reason:
        'React client half (DSH slots, settings pages, composer actions): not mounted. NOTREcode web is Effect UI; React islands in a docklayout panel are not built (dsh-compat README, Gaps 1)',
    })),
  )

const patchRows = (pkg: DshPackage): ReadonlyArray<SkippedRow> =>
  pkg.disables.map(id => ({
    kind: 'patch',
    name: id,
    reason: `its cordis.patch.yml disables the native DSH row ${id}; notrecode has no Loader rows, the matching built-in stays as configured`,
  }))

/** Builds the user-facing report: every registration mapped or skipped with a reason, and the next step. */
export const buildReport = (input: ReportInput): DshReport => {
  const pkg = input.pkg
  const pluginId = DshNaming.pluginIdOf(pkg.name)
  const base = { package: { name: pkg.name, version: pkg.version, root: pkg.root }, pluginId }
  if (Option.isSome(input.unrunnable) || Option.isNone(input.runner))
    return {
      ...base,
      state: 'unsupported',
      importable: false,
      mapped: [],
      skipped: [{ kind: 'package', name: pkg.name, reason: Option.getOrElse(input.unrunnable, () => 'it could not be applied') }, ...clientRow(pkg)],
      settings: null,
      hint: `Nothing to import from ${pkg.name}. Import the Host plugin that uses it instead, or port it as a native plugin (notre plugins create <id>).`,
    }
  const runner = input.runner.value
  const ownOperations = runner.tools.map(tool => tool.operation)
  const kinds = new Map(runner.operations.map(operation => [operation.id, operation.kind]))
  const guardTargets = [...ownOperations, ...input.guardOperations]
  const graph = Schemastery.decodeGraph(runner.settings)
  const schema = graph === undefined ? undefined : Schemastery.toJsonSchema(graph)
  const namespace = input.entry ?? pkg.name
  const profile = Option.getOrUndefined(input.profile)
  const mapped: ReadonlyArray<MappedRow> = [
    ...runner.tools.map((tool): MappedRow => ({
      kind: 'tool',
      from: tool.name,
      to: `${tool.operation} (${kinds.get(tool.operation) ?? 'mutation'}, exposed on every channel)`,
    })),
    ...(schema === undefined
      ? []
      : [
          {
            kind: 'setting' as const,
            from: `settings namespace ${namespace}`,
            to: 'config Schema (JSON Schema from its Schemastery Config), validated at import and passed to the plugin',
            note: 'writes the plugin makes (settings.update/replace) last until it restarts; re-import to change the stored config',
          },
        ]),
    ...(runner.guards > 0 && guardTargets.length > 0
      ? [{ kind: 'guard' as const, from: `tools.guard ×${runner.guards}`, to: `admit on ${guardTargets.join(', ')}` }]
      : []),
    ...runner.events.emitted.map((name): MappedRow => ({
      kind: 'event',
      from: name,
      to: input.forwardEvents ? 'events.publish (source dsh/<package>)' : 'events.publish once granted operation:events.publish',
    })),
    ...(input.forwardEvents && runner.events.emitted.length === 0
      ? [{ kind: 'event' as const, from: 'ctx.emit during a call', to: 'events.publish (source dsh/<package>)' }]
      : []),
    ...runner.typert.map((method): MappedRow => ({
      kind: 'typert',
      from: method.endpoint,
      to: 'operation contract (input JSON Schema)',
      note: 'a Typert remote method needs the DSH Host service behind it, so it is described, not served',
    })),
    ...(profile === undefined
      ? []
      : [
          {
            kind: 'profile' as const,
            from: `${profile.source} row ${profile.id}`,
            to: profile.enabled
              ? 'installation layer: enabled, its config passed to the plugin'
              : 'installation layer: disabled (installed with enable: false)',
          },
        ]),
  ]
  const skipped: ReadonlyArray<SkippedRow> = [
    ...runner.missing.map(name => serviceRow(name, true)),
    ...runner.inject.optional
      .filter(name => !['tools', 'settings', 'connection', 'commands', 'systemPrompt'].includes(name))
      .map(name => serviceRow(name, false)),
    ...runner.asked.filter(name => !runtimeServices.has(name) && !runner.missing.includes(name)).map(name => serviceRow(name, false)),
    ...runner.runtimeTools.map((name): SkippedRow => ({ kind: 'tool', name, reason: DshNaming.runtimeToolReason(name) ?? 'runtime tool' })),
    ...(runner.guards > 0 && guardTargets.length === 0
      ? [{ kind: 'tool' as const, name: `tools.guard ×${runner.guards}`, reason: 'no operation to admit: pass guard (operation ids) to dsh.import' }]
      : []),
    ...runner.commands.map((name): SkippedRow => ({
      kind: 'command',
      name,
      reason: 'DSH slash command: not carried; a notrecode command is an exposed operation',
    })),
    ...runner.prompts.map((name): SkippedRow => ({
      kind: 'prompt',
      name,
      reason: 'system prompt section: not carried; notrecode adds context through agent.context contributions',
    })),
    ...runner.connection.map((name): SkippedRow => ({
      kind: 'api',
      name: `connection.${name}`,
      reason: 'Host API over the DSH client connection (browser RPC): not carried; API methods marked as tools are operations above',
    })),
    // The settings stand-in emits `settings/document-updated` itself when the plugin writes its settings.
    ...runner.events.listened
      .filter(name => name !== 'settings/document-updated')
      .map((name): SkippedRow => ({
        kind: 'event',
        name,
        reason: 'listens for a DSH event no notrecode plugin emits; the reaction never runs',
      })),
    ...(profile?.secretKeys ?? []).map((key): SkippedRow => ({
      kind: 'setting',
      name: key,
      reason: 'secret-looking setting: never copied or shown; store it as secret:ALIAS and configure the plugin to read it',
    })),
    ...(profile?.dynamicKeys ?? []).map((key): SkippedRow => ({
      kind: 'setting',
      name: key,
      reason: '!!js expression DSH evaluates at boot: not evaluated, left out (the plugin default applies)',
    })),
    ...clientRow(pkg),
    ...patchRows(pkg),
  ]
  const importable = runner.state === 'active' && (runner.tools.length > 0 || (runner.guards > 0 && guardTargets.length > 0))
  const state: DshState = runner.state
  /** What to do about this package, in the order the reasons above it are worded. */
  const hintOf = (): string => {
    if (state === 'waiting' && runner.missing.length > 0)
      return `${pkg.name} needs Cordis services notrecode does not provide (${runner.missing.join(', ')}); port it as a native plugin (notre plugins create <id>) onto ${
        runner.missing
          .map(name => serviceEquivalents[name])
          .filter(each => each !== undefined)
          .join(', ') || 'notrecode operations'
      }.`
    if (state === 'failed' || state === 'waiting')
      return `${pkg.name} did not activate (${runner.error ?? state}); fix it in its workspace or port it as a native plugin (notre plugins create <id>).`
    if (importable) return `Import it: notre dsh import ${pkg.root}${profile === undefined ? '' : ` --profile ${profile.source}`}`
    return `${pkg.name} loads, but registers nothing notrecode serves (no tools or guards); nothing to import.`
  }
  const hint = hintOf()
  return {
    ...base,
    state,
    importable,
    mapped,
    skipped,
    settings: schema === undefined ? null : { namespace, schema, keys: profile?.keys ?? [] },
    hint,
  }
}
