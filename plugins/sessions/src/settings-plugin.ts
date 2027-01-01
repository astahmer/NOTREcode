import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { WireError } from '@notrecode/kernel/errors'
import { Host } from '@notrecode/host'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { McpServerAsks, McpServerLike, type ReadStored, storedHidden, type TurnOperations } from '@notrecode/runtime-contracts/mcp-server-asks'
import { Config, Effect, FileSystem, Option, Path, Record, Schema } from 'effect'
import type { HarnessSource, ImportItem, SettingsFile } from './settings-contracts.ts'
import { sessionsSettingsApply, sessionsSettingsPreview } from './settings-contracts.ts'
import { HarnessSettingsReaders, type HarnessFileRole, type HarnessSourceFile } from './settings-readers.ts'
import { type CurrentRule, type CurrentSettings, planImport } from './settings-plan.ts'

interface SettingsImportOptions {
  /** The user home the other harnesses' files are under. Default `HOME`; tests pass a fake one. */
  readonly home?: string
  /** The OS whose layout applies (`darwin`, `linux`, `win32`). Default: this runtime's `Host`; a test passes it. */
  readonly platform?: string
}

/** One file of another harness: where it lives (under the home or the project) and which reader takes it. */
interface SourceFileSpec {
  readonly role: HarnessFileRole
  readonly path: string
}

/** The operations the MCP judge asks who the owner is and which approval mode is set. */
const turnOperations: TurnOperations = {
  membersMe: 'members.me',
  threadsGet: 'threads.get',
  approvalsGetMode: 'approvals.getMode',
  turnPerson: 'agent.turn.person',
}

const McpAddInput = Schema.Struct({ server: McpServerLike })

const addsFingerprint = (items: ReadonlyArray<ImportItem>) => JSON.stringify(items.map(item => item.input))

const decodeServers = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ server: McpServerLike, revision: Schema.NonEmptyString, redacted: Schema.Array(Schema.String) })),
)

/** A stored server whose key the store redacted (`secret:<KEY>` in its config) shows that key as not shown: it reads as changed. */
const hideRedacted = (server: McpServerLike, redacted: ReadonlyArray<string>): McpServerLike => {
  if (redacted.length === 0) return server
  const hide = (values: Record<string, string>) => Record.map(values, (value, key) => (redacted.includes(key) ? storedHidden : value))
  const transport = server.transport
  const hidden =
    transport._tag === 'Stdio'
      ? transport.env === undefined
        ? transport
        : { ...transport, env: hide(transport.env) }
      : transport.headers === undefined
        ? transport
        : { ...transport, headers: hide(transport.headers) }

  return { ...server, transport: hidden }
}

const ListedRules = Schema.Struct({
  rules: Schema.Array(Schema.Struct({ name: Schema.String, tool: Schema.String, match: Schema.optionalKey(Schema.String) })),
})
const decodeRules = Schema.decodeUnknownEffect(ListedRules)

const SettingValues = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) })
const decodeSettings = Schema.decodeUnknownEffect(SettingValues)

const decodeModels = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))

const valueOf = (settings: ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }>, key: string): string | null => {
  const found = settings.find(setting => setting.key === key)
  return found === undefined || typeof found.value !== 'string' ? null : found.value
}

const RouteModel = Schema.Struct({ model: Schema.String, effort: Schema.optionalKey(Schema.NullOr(Schema.String)) })

/** The model and effort of a route setting (`agent-loop.modelRoute`); null when unset. */
const routeOf = (
  settings: ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }>,
  key: string,
): { readonly model: string; readonly effort: string | null } | null =>
  Option.getOrNull(
    Option.map(Schema.decodeUnknownOption(RouteModel)(settings.find(setting => setting.key === key)?.value), route => ({
      model: route.model,
      effort: route.effort ?? null,
    })),
  )

const ProfileDocument = Schema.Struct({ document: Schema.Json })
const decodeProfileDocument = Schema.decodeUnknownOption(ProfileDocument)

/** One failed item's line: the wire error's tag and its recovery path. */
const reasonOf = (error: WireError) => `${error._tag}: ${error.hint ?? 'the operation refused it'}`

/**
 * Settings import: reads the configuration of another harness (Claude Code, Codex, opencode, pi) and turns what it can
 * into NOTREcode operations. A preview changes nothing and shows every environment or header value as a `secret:ALIAS`
 * reference; an apply recomputes that preview and runs one operation per item, so a missing plugin, a conflict or a
 * refused write fails that item alone.
 */
export const settingsImportPlugin = (options: SettingsImportOptions = {}) =>
  definePlugin({
    id: 'sessions-settings',
    version: '0.1.0',
    operations: [sessionsSettingsPreview, sessionsSettingsApply],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = options.home ?? Option.getOrUndefined(yield* Config.option(Config.String('HOME')))
      // An explicit home is a whole user home: the environment's Codex and XDG directories belong to the real one, so the
      // layout alone decides where each harness keeps its files.
      const env = options.home === undefined ? yield* InstallationDirectories.environment : { HOME: options.home }
      const platform = options.platform ?? (yield* Host).platform
      const homes = InstallationDirectories.harnessesOf({ env, platform, path })
      const codexDir = homes.codex
      const opencodeConfig = homes.opencodeConfig
      const claudeHome = homes.claude ?? (home === undefined ? undefined : path.join(home, '.claude'))
      const piHome = homes.pi ?? (home === undefined ? undefined : path.join(home, '.pi'))

      const specsOf = (input: { readonly source: HarnessSource; readonly project: string | undefined }): ReadonlyArray<SourceFileSpec> => {
        if (home === undefined) return []
        const project = input.project
        if (input.source === 'claude')
          return [
            { role: 'claude', path: path.join(home, '.claude.json') },
            ...(claudeHome === undefined ? [] : [{ role: 'claude-permissions' as const, path: path.join(claudeHome, 'settings.json') }]),
            ...(project === undefined
              ? []
              : [
                  { role: 'claude' as const, path: path.join(project, '.mcp.json') },
                  { role: 'claude-permissions' as const, path: path.join(project, '.claude', 'settings.json') },
                ]),
          ]
        if (input.source === 'codex') return codexDir === undefined ? [] : [{ role: 'codex', path: path.join(codexDir, 'config.toml') }]
        if (input.source === 'opencode')
          return [
            ...(opencodeConfig === undefined
              ? []
              : [
                  { role: 'opencode' as const, path: path.join(opencodeConfig, 'opencode.json') },
                  { role: 'opencode' as const, path: path.join(opencodeConfig, 'opencode.jsonc') },
                ]),
            ...(project === undefined ? [] : [{ role: 'opencode' as const, path: path.join(project, 'opencode.json') }]),
          ]
        return piHome === undefined ? [] : [{ role: 'pi', path: path.join(piHome, 'agent', 'settings.json') }]
      }

      /** Every file of the source, read once: a missing file is `missing`, one that does not decode becomes `invalid` later. */
      const readFiles = (input: { readonly source: HarnessSource; readonly project: string | undefined }) =>
        Effect.gen(function* () {
          const read = yield* Effect.forEach(specsOf(input), spec =>
            Effect.map(Effect.option(fs.readFileString(spec.path)), text => ({ spec, text: Option.getOrUndefined(text) })),
          )

          const files: ReadonlyArray<SettingsFile> = read.map(entry =>
            entry.text === undefined ? { path: entry.spec.path, status: 'missing', reason: null } : { path: entry.spec.path, status: 'read', reason: null },
          )
          const present: ReadonlyArray<HarnessSourceFile> = read.flatMap(entry =>
            entry.text === undefined ? [] : [{ path: entry.spec.path, role: entry.spec.role, text: entry.text }],
          )
          return { files, present }
        })

      /** What this installation already has, from whichever plugins are loaded: an absent one leaves its part null. */
      const currentState = (profileNames: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const present = (id: string) => Effect.map(Effect.option(kernel.operation(id)), Option.isSome)

          const servers = (yield* present('mcp.servers.config'))
            ? yield* kernel.invokeEncoded('mcp.servers.config', { includeRevision: true }).pipe(
                Effect.flatMap(decodeServers),
                Effect.map(rows => new Map(rows.map(row => [row.server.name, { ...hideRedacted(row.server, row.redacted), revision: row.revision }]))),
                Effect.orElseSucceed(() => null),
              )
            : null

          const rules = (yield* present('policies.list'))
            ? yield* kernel.invokeEncoded('policies.list', {}).pipe(
                Effect.flatMap(decodeRules),
                Effect.map(rows => new Map<string, CurrentRule>(rows.rules.map(rule => [rule.name, { tool: rule.tool, match: rule.match ?? '' }]))),
                Effect.orElseSucceed((): ReadonlyMap<string, CurrentRule> | null => null),
              )
            : null

          const settingRows = (key: string) =>
            kernel.invokeEncoded('config.get', { key }).pipe(
              Effect.flatMap(decodeSettings),
              Effect.map(settings => settings.settings),
              Effect.orElseSucceed((): ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }> => []),
            )
          const setting = (key: string) =>
            kernel.invokeEncoded('config.get', { key }).pipe(
              Effect.flatMap(decodeSettings),
              Effect.map(settings => valueOf(settings.settings, key)),
              Effect.orElseSucceed((): string | null => null),
            )
          const rawSetting = (key: string) =>
            kernel.invokeEncoded('config.get', { key }).pipe(
              Effect.flatMap(decodeSettings),
              Effect.map(settings => settings.settings.find(entry => entry.key === key)?.value),
              // `config.get` refuses an unknown key; that setting is not registered in this installation.
              Effect.orElseSucceed((): Schema.Json | undefined => undefined),
            )
          const hasConfig = yield* present('config.get')
          const mode = hasConfig ? yield* setting('approvals.mode') : null
          const route = hasConfig
            ? yield* settingRows('agent-loop.modelRoute').pipe(
                Effect.map(settings => routeOf(settings, 'agent-loop.modelRoute')),
                Effect.orElseSucceed((): { readonly model: string; readonly effort: string | null } | null => null),
              )
            : null
          const model = route?.model ?? null
          const modelEffort = route?.effort ?? null
          const sandbox = hasConfig ? yield* rawSetting('tools.sandbox') : undefined
          const projectDocBytes = hasConfig ? yield* rawSetting('agent-runtimes.codexProjectDocBytes') : undefined
          const rawProfileDefault = hasConfig ? yield* rawSetting('profile.default') : undefined
          const profileDefault = rawProfileDefault === undefined ? undefined : typeof rawProfileDefault === 'string' ? rawProfileDefault : null
          let profiles: ReadonlyMap<string, Schema.Json> | undefined
          if (yield* present('profiles.get')) {
            const entries = yield* Effect.forEach(profileNames, name =>
              kernel.invokeEncoded('profiles.get', { name }).pipe(
                Effect.map(output => Option.getOrUndefined(decodeProfileDocument(output))?.document),
                Effect.orElseSucceed(() => undefined),
                Effect.map(document => (document === undefined ? undefined : ([name, document] as const))),
              ),
            )
            profiles = new Map(entries.filter((entry): entry is readonly [string, Schema.Json] => entry !== undefined))
          }

          const models = (yield* present('models.list'))
            ? yield* kernel.invokeEncoded('models.list', {}).pipe(
                Effect.flatMap(decodeModels),
                Effect.map(rows => new Set(rows.map(row => row.id))),
                Effect.orElseSucceed((): ReadonlySet<string> | null => null),
              )
            : null

          return { servers, rules, mode, model, modelEffort, models, sandbox, projectDocBytes, profileDefault, profiles } satisfies CurrentSettings
        })

      const projectOf = (project: string | undefined) =>
        Effect.gen(function* () {
          if (project !== undefined) return project
          return (yield* CurrentInvocation).scope.project
        })

      const preview = (input: typeof sessionsSettingsPreview.input.Type) =>
        Effect.gen(function* () {
          const project = yield* projectOf(input.project)
          const { files, present } = yield* readFiles({ source: input.source, project })
          const read = HarnessSettingsReaders.read({ source: input.source, project, files: present })
          const invalid = new Map(read.invalid.map(entry => [entry.path, entry.reason]))
          const settingsFiles: ReadonlyArray<SettingsFile> = files.map(file =>
            invalid.has(file.path) ? { path: file.path, status: 'invalid', reason: invalid.get(file.path) ?? 'not readable' } : file,
          )
          const current = yield* currentState(read.settings.profiles.map(profile => profile.name))
          const planned = planImport({ source: input.source, settings: read.settings, current })
          const items = planned.items
          yield* Effect.annotateCurrentSpan({
            source: input.source,
            items: items.length,
            skipped: planned.skipped.length,
            secrets: new Set(items.flatMap(item => item.secrets)).size,
          })

          return { source: input.source, files: settingsFiles, items, skipped: planned.skipped, servers: current.servers }
        }).pipe(Effect.withSpan('sessions settings preview'))

      /** The items an apply runs: `new` by default, or the named ones unless their status says there is nothing to do. */
      const selectedFor = (planned: ReadonlyArray<ImportItem>, items: ReadonlyArray<string> | undefined) =>
        planned.filter(item =>
          items === undefined
            ? item.status === 'new'
            : items.includes(item.id) && item.status !== 'same' && item.status !== 'unsupported' && item.status !== 'unavailable',
        )

      // Admission runs again on approval. Keep the decision with that decoded input
      // and consume it before preview can start another invocation.
      const judgedAdds = new WeakMap<typeof sessionsSettingsApply.input.Type, string>()

      const apply = (input: typeof sessionsSettingsApply.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const judged = judgedAdds.get(input)
          judgedAdds.delete(input)
          const planned = yield* preview(input.project === undefined ? { source: input.source } : { source: input.source, project: input.project })
          const selected = new Set(selectedFor(planned.items, input.items).map(item => item.id))
          // The servers this apply would add must be the ones the guard judged; a file changed since then adds none of them.
          const adds = selectedFor(planned.items, input.items).filter(item => item.operation === 'mcp.servers.add' && item.input !== null)
          const unchanged = judged !== undefined && judged === addsFingerprint(adds)
          const applied: Array<{ id: string; ok: boolean; error: string | null }> = []
          const skipped: Array<{ id: string; reason: string }> = []
          // One call per item, in preview order: each keeps its own journal entry and a refusal never aborts the batch.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- items apply in preview order, one refusal never aborts the rest
          for (const item of planned.items) {
            if (!selected.has(item.id)) {
              skipped.push({ id: item.id, reason: `status ${item.status}: ${item.reason ?? 'nothing to apply'}` })
              continue
            }
            if (item.operation === null || item.input === null) {
              skipped.push({ id: item.id, reason: item.reason ?? 'no operation to run' })
              continue
            }
            if (item.operation === 'mcp.servers.add' && !unchanged) {
              skipped.push({
                id: item.id,
                reason: 'the MCP servers changed since the question was read, so none was added: run the same apply again to ask about them',
              })
              continue
            }
            const call = kernel.invokeEncoded(item.operation, item.input)
            // This action asked for the servers it adds; rules and settings stay the caller's own to change.
            const outcome = yield* Effect.result(item.operation === 'mcp.servers.add' ? Participants.asPartOf('sessions')(call) : call)
            applied.push({ id: item.id, ok: outcome._tag === 'Success', error: outcome._tag === 'Success' ? null : reasonOf(outcome.failure) })
          }
          yield* Effect.annotateCurrentSpan({
            source: input.source,
            applied: applied.filter(entry => entry.ok).length,
            failed: applied.filter(entry => !entry.ok).length,
            skipped: skipped.length,
          })

          return { applied, skipped }
        }).pipe(Effect.withSpan('sessions settings apply'))

      // The servers a batch would add are judged as the apply reads them now, by the same rule `mcp.servers.add` asks by:
      // one question names each of them, and the yes covers exactly those. The inner calls then run as this service.
      const guardApply = (input: typeof sessionsSettingsApply.input.Type) =>
        Effect.gen(function* () {
          const planned = yield* preview(input.project === undefined ? { source: input.source } : { source: input.source, project: input.project }).pipe(
            Effect.option,
          )
          if (Option.isNone(planned))
            return Verdict.deny(
              `the settings plan for ${input.source} cannot be read, so the MCP servers it would add cannot be shown. Next: run \`notre sessions settings preview --source ${input.source}\` to see why, then apply again.`,
            )
          const adds = selectedFor(planned.value.items, input.items).filter(item => item.operation === 'mcp.servers.add' && item.input !== null)
          const decoded = yield* Effect.forEach(adds, item =>
            Schema.decodeUnknownEffect(McpAddInput)(item.input).pipe(
              Effect.map(entry => Option.some(entry.server)),
              Effect.catch(() => Effect.succeed(Option.none<McpServerLike>())),
            ),
          )
          if (decoded.some(Option.isNone))
            return Verdict.deny(
              `an MCP server in the settings plan for ${input.source} cannot be read, so it cannot be shown. Next: run \`notre sessions settings preview --source ${input.source}\` to see why, then apply again.`,
            )
          const servers = decoded.flatMap(server => (Option.isSome(server) ? [server.value] : []))
          const readStored: ReadStored = name => Effect.succeed(Option.fromUndefinedOr(planned.value.servers?.get(name)))
          const verdict = yield* McpServerAsks.judgeServerAdds(readStored, sessionsSettingsApply.id, turnOperations)(servers)
          if (verdict._tag !== 'Deny') judgedAdds.set(input, addsFingerprint(adds))

          return verdict
        })

      return [
        contribute(sessionsSettingsPreview).impl({
          name: 'files',
          strength: 'default',
          run: input => Effect.map(preview(input), ({ source, files, items, skipped }) => ({ source, files, items, skipped })),
        }),
        contribute(sessionsSettingsApply).impl({ name: 'files', strength: 'default', run: apply }),
        contribute(sessionsSettingsApply).admit({ name: 'server-asks', guard: guardApply }),
      ]
    }),
  })
