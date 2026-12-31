import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, Ref, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type ListedRule,
  operations,
  PolicyChangeDenied,
  PolicyPatternInvalid,
  policiesCheck,
  policiesList,
  policiesRemove,
  policiesSave,
  PoliciesOptions,
} from './contracts.ts'
import { PolicyMatch } from './rules.ts'
import { makeRuleStore, migrations } from './store.ts'
import { policiesPanel } from './ui-metadata.ts'

const ownReads = new Set<string>([policiesList.id, policiesCheck.id])

/** A check reads one pragma and some rules from memory, well under a millisecond: at this it waited for something. */
const slowCheckMillis = 20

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
            lines: ['{enabled|map:true=on,false=off}\t{name}\t{tool}\t{match|default:*}\t{source}[[\t{reason}]]'],
            empty: 'no policies; add one with `notre policies save <name> --tool <operation> --match <regex> --reason <why>`.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: policiesCheck.id,
      cli: { positional: ['tool'] },
      render: { _tag: 'Text', lines: ['{denied|map:true=denied,false=allowed}[[ by {rule}]][[: {reason}]]'] },
    },
    {
      _tag: 'Tool',
      operation: policiesSave.id,
      cli: { positional: ['name'] },
      render: { _tag: 'Text', lines: ['{replaced|map:true=replaced,false=saved} policy {rule.name}: {rule.tool} /{rule.match}/'] },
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
 * Deny policies as an `admit` guard on every operation, so the refusal holds for agent tools, MCP callers, generated
 * commands and nested code-mode calls alike. Verdicts combine as Deny > Ask > Allow, so no approval lets a denied call
 * through. Setup needs the entry point's `SqlClient`.
 */
export const policiesPlugin = (options: PoliciesOptions = {}) =>
  definePlugin({
    id: 'policies',
    version: '0.1.0',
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
        source: 'config',
      }))

      // Saved rules are cached and reloaded when another connection (a `notre policies save` in another process) committed.
      const cache = yield* Ref.make<{ readonly version: number; readonly rules: ReadonlyArray<ListedRule> }>({ version: -1, rules: [] })
      const dataVersion = sql<{ readonly data_version: number }>`PRAGMA data_version`.pipe(Effect.map(rows => rows[0]?.data_version ?? 0))
      const reload = Effect.gen(function* () {
        const version = yield* Effect.orElseSucceed(dataVersion, () => -2)
        const saved = (yield* store.all).map((rule): ListedRule => ({ ...rule, source: 'saved' }))
        yield* Ref.set(cache, { version, rules: saved })

        return saved
      })
      const savedRules = Effect.gen(function* () {
        const current = yield* Ref.get(cache)
        const version = yield* Effect.orElseSucceed(dataVersion, () => -2)

        return version === current.version ? current.rules : yield* reload
      })
      const allRules = Effect.map(savedRules, saved => [...configured, ...saved])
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
          name: `deny:${operation.id}`,
          guard: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              if (exempt.has(invocation.participant.kind)) return Verdict.allow
              const startedAt = yield* Clock.currentTimeMillis
              // A rule set that cannot be read fails closed for the configured rules and open for nothing else.
              const rules = yield* Effect.orElseSucceed(allRules, () => configured)

              const rule = yield* PolicyMatch.denying(rules, { tool: operation.id, input })
              const tookMillis = (yield* Clock.currentTimeMillis) - startedAt
              // Every call of an agent passes here, and the trace totals count those calls already. A span for each check
              // that allowed one was 535 of the 5,000 a server kept (2026-12-24), so only a refusal or a slow one leaves one.
              if (rule !== undefined || tookMillis >= slowCheckMillis)
                yield* Effect.void.pipe(
                  Effect.withSpan('policies check', { attributes: { operation: operation.id, denied: rule?.name ?? '', 'took.ms': tookMillis } }),
                )

              return rule === undefined ? Verdict.allow : Verdict.deny(PolicyMatch.refusal(rule))
            }),
        }),
      })

      return [
        guard,
        contribute(policiesList).impl({ name: 'rules', strength: 'default', run: () => Effect.map(allRules, rules => ({ rules })) }),
        contribute(policiesCheck).impl({
          name: 'rules',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const rules = yield* allRules
              // A call without arguments serializes as `null`, the same text a rule matches an empty input against.
              const rule = yield* PolicyMatch.denying(rules, { tool: input.tool, input: input.arguments ?? null })

              return rule === undefined ? { denied: false, rule: null, reason: null } : { denied: true, rule: rule.name, reason: PolicyMatch.refusal(rule) }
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
                  hint: 'Use an RE2 expression, or leave --match empty to deny every call of the tool.',
                })
              const rule = { name: input.name, tool: input.tool, match, reason: input.reason ?? '', enabled: input.enabled ?? true }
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
