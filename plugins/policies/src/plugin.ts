import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ClaudePermissions, type ClaudeSettingsFile } from './claude.ts'
import {
  type ClaudeInfo,
  type ListedRule,
  operations,
  PolicyChangeDenied,
  PolicyPatternInvalid,
  policiesCheck,
  policiesList,
  policiesRemove,
  policiesSave,
  PoliciesOptions,
  type UnmappedRule,
} from './contracts.ts'
import { PolicyMatch } from './rules.ts'
import { makeRuleStore, migrations } from './store.ts'
import { policiesPanel } from './ui-metadata.ts'

const ownReads = new Set<string>([policiesList.id, policiesCheck.id])

/** A check reads one pragma and some rules from memory, well under a millisecond: at this it waited for something. */
const slowCheckMillis = 20

/** What the plugin needs to locate and trust Claude Code's settings files; a test passes its scratch home and project. */
export interface PoliciesRuntime {
  /** The person's home (`~`), for `~/.claude/settings.json`; omitted reads `HOME` from the environment. */
  readonly home?: string | undefined
  /** Claude's own configuration directory; omitted resolves `CLAUDE_CONFIG_DIR` or `~/.claude`. */
  readonly claudeHome?: string | undefined
  /** The project whose `.claude/settings*.json` may be read; omitted reads the runtime's project. */
  readonly project?: string | null | undefined
  /** Whether the project is trusted; omitted trusts no project (fail closed). */
  readonly projectTrusted?: Effect.Effect<boolean> | undefined
}

/** Whether a call would ask a person under the approval modes (`tools-core` `approvals`) when no rule decided it. */
const wouldAsk = (operation: AnyOperation): boolean =>
  operation.kind === 'mutation' || operation.changesFiles !== undefined || operation.asksAs !== undefined

const exposures = exposeTools({
  name: 'policies',
  entries: [
    {
      _tag: 'Tool',
      operation: policiesList.id,
      render: {
        _tag: 'Text',
        lines: [
          {
            each: 'rules',
            lines: ['{effect|map:deny=deny,ask=ask,allow=allow}\\t{enabled|map:true=on,false=off}\\t{name}\\t{tool}\\t{match|default:*}\\t{source}[[\\t{reason}]]'],
            empty: 'no policies; add one with `notre policies save <name> --tool <operation> --match <regex> --reason <why>`.',
          },
          { when: '{unmapped|count|unless:0}', lines: ['', { each: 'unmapped', lines: ['unmapped\\t{rule}\\t{source}\\t{reason}'] }] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: policiesCheck.id,
      cli: { positional: ['tool'] },
      render: {
        _tag: 'Text',
        lines: ['{verdict|map:deny=denied,ask=asks,allow=allowed}[[ by {rule}]][[: {reason}]]'],
      },
    },
    {
      _tag: 'Tool',
      operation: policiesSave.id,
      cli: { positional: ['name'] },
      render: { _tag: 'Text', lines: ['{replaced|map:true=replaced,false=saved} policy {rule.name}: {rule.effect} {rule.tool} /{rule.match}/'] },
    },
    {
      _tag: 'Tool',
      operation: policiesRemove.id,
      destructive: true,
      cli: { positional: ['name'] },
      render: { _tag: 'Text', lines: ['{removed|map:true=removed,false=no saved policy had that name}'] },
    },
  ],
})

/**
 * The plugin's UI (`plans/work/plugin-ui.md` §7, row `policies`): one panel kind, drawn by its own Effect UI island,
 * which the shell loads when the panel is first opened. `contributeUi` is already `whenLoaded`, so a kernel without the
 * layout plugin still loads this one.
 */
const policiesUi = contributeUi({ plugin: 'policies', entries: [policiesPanel] })

/**
 * Permission policies as an `admit` guard on every operation, so deny, ask and allow hold for agent tools, MCP
 * callers, generated commands and nested code-mode calls alike. Verdicts combine as Deny > Ask > Allow; an allow rule
 * also lets `tools-core`'s approval guard skip its prompt (it asks `policies.check`). Setup needs the entry point's
 * `SqlClient`; reading Claude Code's settings also needs the file system and path services.
 */
export const policiesPlugin = (options: PoliciesOptions = {}, runtime: PoliciesRuntime = {}) =>
  definePlugin({
    id: 'policies',
    version: '0.2.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(PoliciesOptions)(options)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'policies', migrations })
      const store = makeRuleStore(sql)
      const exempt = new Set(settings.exempt ?? ['human'])
      const configured: ReadonlyArray<ListedRule> = (settings.rules ?? []).map(rule => ({
        name: rule.name,
        tool: rule.tool,
        match: rule.match ?? '',
        reason: rule.reason ?? '',
        enabled: rule.enabled ?? true,
        effect: rule.effect ?? 'deny',
        source: 'config',
      }))

      /** `~/.claude/settings.json` and, only for a trusted project, its `.claude/settings.json` and `.local.json`. */
      const claudeRead = yield* Effect.gen(function* () {
        if (settings.claudeSettings !== true) return undefined
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const locations = Option.getOrNull(Option.flatMap(yield* Effect.serviceOption(RuntimeLocations), Option.fromNullishOr))
        const project = runtime.project === undefined ? (locations?.project ?? null) : runtime.project
        const env = runtime.home === undefined ? yield* InstallationDirectories.environment : { HOME: runtime.home }
        const homes = InstallationDirectories.harnessesOf({ env, platform: 'linux', path })
        const claudeHome = runtime.claudeHome ?? homes.claude
        const home = runtime.home ?? env['HOME'] ?? env['USERPROFILE']
        const files: Array<ClaudeSettingsFile> = []
        const skipped: Array<{ readonly path: string; readonly reason: string }> = []
        const readFile = (filePath: string, source: ClaudeSettingsFile['source']) =>
          Effect.gen(function* () {
            const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))
            if (!exists) return false
            const text = yield* Effect.option(fs.readFileString(filePath))
            if (Option.isNone(text)) {
              skipped.push({ path: filePath, reason: 'the file could not be read' })
              return true
            }
            files.push({ source, path: filePath, text: text.value })

            return true
          })
        if (claudeHome !== undefined) yield* readFile(path.join(claudeHome, 'settings.json'), 'claude-user')
        if (project !== null) {
          const trusted =
            runtime.projectTrusted === undefined ? false : yield* runtime.projectTrusted.pipe(Effect.orElseSucceed(() => false))
          const projectFiles = [
            ['settings.json', 'claude-project'],
            ['settings.local.json', 'claude-local'],
          ] as const
          yield* Effect.forEach(
            projectFiles,
            ([name, source]) =>
              Effect.gen(function* () {
                const filePath = path.join(project, '.claude', name)
                if (!trusted) {
                  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))
                  if (exists)
                    skipped.push({ path: filePath, reason: 'the project is not trusted: run `notre trust` to load its .claude settings' })
                  return
                }
                yield* readFile(filePath, source)
              }),
            { concurrency: 1 },
          )
        }

        return ClaudePermissions.read({ files, places: { home, claudeHome }, skipped })
      })

      const claudeInfo: ClaudeInfo | undefined =
        claudeRead === undefined
          ? undefined
          : (() => {
              const mode = claudeRead.defaultMode === undefined ? undefined : ClaudePermissions.mode(claudeRead.defaultMode)
              return {
                files: [...claudeRead.files],
                skipped: [...claudeRead.skipped],
                defaultMode: claudeRead.defaultMode ?? null,
                mode: mode?.mode ?? null,
                dontAsk: mode?.dontAsk === true,
                pending: mode?.pending ?? null,
              } satisfies ClaudeInfo
            })()
      const claudeRules: ReadonlyArray<ListedRule> = claudeRead?.rules ?? []
      const unmapped: ReadonlyArray<UnmappedRule> = claudeRead?.unmapped ?? []
      const dontAsk = claudeInfo?.dontAsk === true

      // Saved rules are cached and reloaded when another connection (a `notre policies save` in another process) committed.
      const cache = yield* Ref.make<{ readonly version: number; readonly rules: ReadonlyArray<ListedRule> }>({ version: -1, rules: [] })
      const dataVersion = sql<{ readonly data_version: number }>`PRAGMA data_version`.pipe(Effect.map(rows => rows[0]?.data_version ?? 0))
      const reload = Effect.gen(function* () {
        const version = yield* Effect.orElseSucceed(dataVersion, () => -2)
        const saved = (yield* store.all).map((rule): ListedRule => ({ ...rule, effect: rule.effect, source: 'saved' }))
        yield* Ref.set(cache, { version, rules: saved })

        return saved
      })
      const savedRules = Effect.gen(function* () {
        const current = yield* Ref.get(cache)
        const version = yield* Effect.orElseSucceed(dataVersion, () => -2)

        return version === current.version ? current.rules : yield* reload
      })
      const staticRules: ReadonlyArray<ListedRule> = [...configured, ...claudeRules]
      const allRules = Effect.map(savedRules, saved => [...configured, ...saved, ...claudeRules])
      yield* reload

      const humanOnly = Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        if (Participants.actsAsPerson(invocation.participant)) return
        return yield* new PolicyChangeDenied({
          message: `${invocation.participant.id} may not change policies`,
          hint: 'Only a person can change policies. Ask a person to run `notre policies save` or `notre policies remove` themselves.',
        })
      })

      const guard = contributeEach({
        select: operation => !ownReads.has(operation.id),
        build: operation => ({
          phase: 'admit',
          name: `policy:${operation.id}`,
          guard: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              if (exempt.has(invocation.participant.kind)) return Verdict.allow
              const startedAt = yield* Clock.currentTimeMillis
              // A rule set that cannot be read fails closed for the configured and Claude rules and open for nothing else.
              const rules = yield* Effect.orElseSucceed(allRules, () => staticRules)
              const decision = yield* PolicyMatch.decide(rules, { tool: operation.id, input }, { dontAsk, wouldAsk: dontAsk && wouldAsk(operation) })
              const tookMillis = (yield* Clock.currentTimeMillis) - startedAt
              const denied = decision.verdict === 'deny'
              // Every call of an agent passes here, and the trace totals count those calls already. A span for each check
              // that allowed one was 535 of the 5,000 a server kept (2026-12-24), so only a refusal or a slow one leaves one.
              if (denied || tookMillis >= slowCheckMillis)
                yield* Effect.void.pipe(
                  Effect.withSpan('policies check', {
                    attributes: { operation: operation.id, denied: denied ? (decision.rule?.name ?? '') : '', 'took.ms': tookMillis },
                  }),
                )

              if (decision.verdict === 'deny') return Verdict.deny(decision.reason ?? PolicyMatch.dontAskRefusal)
              if (decision.verdict === 'ask') return Verdict.ask(decision.reason ?? `policy asks before ${operation.id} runs`)
              return Verdict.allow
            }),
        }),
      })

      return [
        guard,
        contribute(policiesList).impl({
          name: 'rules',
          strength: 'default',
          run: () =>
            Effect.map(allRules, rules => ({
              rules,
              ...(unmapped.length === 0 ? {} : { unmapped }),
              ...(claudeInfo === undefined ? {} : { claude: claudeInfo }),
            })),
        }),
        contribute(policiesCheck).impl({
          name: 'rules',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const rules = yield* Effect.orElseSucceed(allRules, () => staticRules)
              // A call without arguments serializes as `null`, the same text a rule matches an empty input against.
              let wouldAskTool = false
              if (dontAsk) {
                const kernel = yield* Kernel
                const registered = yield* kernel.operations
                const operation = registered.find(candidate => candidate.id === input.tool || PolicyMatch.toolNameOf(candidate.id) === input.tool)
                wouldAskTool = operation === undefined ? true : wouldAsk(operation)
              }
              const decision = yield* PolicyMatch.decide(
                rules,
                { tool: input.tool, input: input.arguments ?? null },
                { dontAsk, wouldAsk: wouldAskTool },
              )

              return {
                verdict: decision.verdict,
                denied: decision.verdict === 'deny',
                rule: decision.rule?.name ?? null,
                reason: decision.reason ?? null,
              }
            }),
        }),
        contribute(policiesSave).impl({
          name: 'rules',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* humanOnly
              const match = input.match ?? ''
              const problem = yield* PolicyMatch.patternProblem(match)
              if (problem !== undefined)
                return yield* new PolicyPatternInvalid({
                  message: problem,
                  hint: 'Use an RE2 expression, or leave --match empty to match every call of the tool.',
                })
              const rule = {
                name: input.name,
                tool: input.tool,
                match,
                reason: input.reason ?? '',
                enabled: input.enabled ?? true,
                effect: input.effect ?? 'deny',
              }
              const replaced = (yield* savedRules).some(existing => existing.name === rule.name)
              yield* store.put(rule, yield* Clock.currentTimeMillis)
              yield* reload

              return { rule, replaced }
            }),
        }),
        contribute(policiesRemove).impl({
          name: 'rules',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* humanOnly
              const removed = yield* store.remove(input.name)
              yield* reload

              return { removed }
            }),
        }),
        whenLoaded(exposures),
        policiesUi,
      ]
    }),
  })
