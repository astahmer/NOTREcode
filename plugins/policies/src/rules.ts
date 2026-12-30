import { compilePattern } from '@notrecode/kernel/pattern'
import type { PatternTest } from '@notrecode/kernel/pattern-sync'
import { Effect, type Schema } from 'effect'
import type { PolicyEffect, PolicyRule } from './contracts.ts'

/**
 * Ported from `@dshfiles/policies` 0.1.0 `src/policies.ts` (MIT): the tool glob, the argument pattern, fail-closed
 * compilation and the refusal text. Extensions: a rule's effect (`deny`, `ask`, `allow`) and Claude Code's precedence
 * deny > ask > allow; a rule names a notrecode operation id or the agent tool name derived from it (`shell.run` or
 * `shell_run`), and refusals point at notrecode's commands instead of DSH Settings.
 */

// oxlint-disable-next-line notrecode/no-module-state -- compiled patterns by source; a fresh copy compiles again
const patterns = new Map<string, PatternTest>()

const compiled = (source: string) => {
  const known = patterns.get(source)
  if (known !== undefined) return Effect.succeed(known)
  return compilePattern(source).pipe(
    Effect.tap(pattern =>
      Effect.sync(() => {
        patterns.set(source, pattern)
      }),
    ),
  )
}

const toolPattern = (glob: string): string =>
  `^${glob
    .split('*')
    .map(part => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*')}$`

/** The agent tool name of an operation, as `@notrecode/agent-loop`'s `toolNameOf` derives it (`fs.applyPatch` → `fs_applyPatch`). */
const toolNameOf = (operationId: string) => operationId.replaceAll(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64)

/** A rule's tool glob in tool-name spelling: every character a tool name cannot hold becomes `_`, `*` stays a wildcard. */
const toolGlobOf = (glob: string) => glob.replaceAll(/[^A-Za-z0-9_*-]/gu, '_')

/** Whether a pattern compiles; a saved rule must, a configured one that does not denies every call of its tool. */
const patternProblem = (source: string) =>
  compiled(source).pipe(Effect.match({ onFailure: error => `${error.message} ${error.hint}`, onSuccess: () => undefined }))

const serialize = (input: Schema.Json): string => {
  try {
    return JSON.stringify(input ?? null) ?? 'null'
  } catch {
    return String(input)
  }
}

/**
 * Whether a rule matches a call under its effect. A pattern that cannot compile fails closed for deny and ask (`true`,
 * with the compile error as its reason); an allow rule that cannot compile allows nothing.
 */
const matches = <Rule extends PolicyRule>(
  rule: Rule,
  call: { readonly tool: string; readonly input: Schema.Json },
  effect: PolicyEffect,
  toolName: string,
  serialized: { current: string | undefined },
): Effect.Effect<Rule | undefined> =>
  Effect.gen(function* () {
    if (!rule.enabled) return undefined
    const operation = yield* compiled(toolPattern(rule.tool))
    if (!operation.test(call.tool)) {
      const tool = yield* compiled(toolPattern(toolGlobOf(rule.tool)))
      if (!tool.test(toolName)) return undefined
    }
    if (rule.match === '') return rule
    serialized.current ??= serialize(call.input)
    const pattern = yield* compiled(rule.match)

    return pattern.test(serialized.current) ? rule : undefined
  }).pipe(
    Effect.catch(error =>
      Effect.succeed(effect === 'allow' ? undefined : ({ ...rule, reason: `${error.message} ${error.hint}` } as Rule)),
    ),
    Effect.catchDefect(() =>
      Effect.succeed(
        effect === 'allow'
          ? undefined
          : ({ ...rule, reason: 'The pattern could not run. Check the policy and simplify its pattern.' } as Rule),
      ),
    ),
  )

const refusal = (rule: PolicyRule): string =>
  `Denied by policy “${rule.name}”${rule.reason === '' ? '' : `: ${rule.reason}`}. Policies are fixed by a person (\`notre policies list\`); no approval or retry can allow this call, so choose another approach or ask a person to change the policy.`

const askReason = (rule: PolicyRule): string =>
  `Policy “${rule.name}” requires approval${rule.reason === '' ? '' : `: ${rule.reason}`}. Approve this call to run it, or ask the user to change the rule (\`notre policies list\`).`

const dontAskRefusal =
  'Denied because Claude Code’s permissions.defaultMode is dontAsk: this call would otherwise ask and no allow rule matches it. Add an allow rule to .claude/settings.json or change permissions.defaultMode, then retry.'

const askDeniedInDontAsk = (rule: PolicyRule): string =>
  `Denied because Claude Code’s permissions.defaultMode is dontAsk: the ask rule “${rule.name}” would prompt. Add an allow rule that matches this call or change permissions.defaultMode.`

/** One call's decision under the rules: the effect that decides, the rule that matched it (when one did), and the text. */
export interface PolicyDecision<Rule extends PolicyRule = PolicyRule> {
  readonly verdict: PolicyEffect
  readonly rule?: Rule
  readonly reason?: string
}

/** Rule effects in the precedence Claude Code documents: deny, then ask, then allow. */
const precedences = ['deny', 'ask', 'allow'] as const

const effectOf = (rule: PolicyRule): PolicyEffect => rule.effect ?? 'deny'

const decideUnderRules = <Rule extends PolicyRule>(
  rules: ReadonlyArray<Rule>,
  call: { readonly tool: string; readonly input: Schema.Json },
): Effect.Effect<{ readonly verdict: PolicyEffect; readonly rule: Rule } | undefined> =>
  Effect.gen(function* () {
    const toolName = toolNameOf(call.tool)
    const serialized: { current: string | undefined } = { current: undefined }
    for (const effect of precedences) {
      for (const candidate of rules) {
        if (effectOf(candidate) !== effect) continue
        const rule = yield* matches(candidate, call, effect, toolName, serialized)
        if (rule !== undefined) return { verdict: effect, rule }
      }
    }

    return undefined
  })

/**
 * What the rules say for one call, before the approval mode: deny > ask > allow; `allow` with no rule when none matched.
 * `dontAsk` turns a matching ask into a denial and reports `wouldAsk` calls that no allow rule covered as denials.
 */
const decide = <Rule extends PolicyRule>(
  rules: ReadonlyArray<Rule>,
  call: { readonly tool: string; readonly input: Schema.Json },
  options?: { readonly dontAsk?: boolean; readonly wouldAsk?: boolean },
): Effect.Effect<PolicyDecision<Rule>> =>
  Effect.gen(function* () {
    const matched = yield* decideUnderRules(rules, call)
    const dontAsk = options?.dontAsk === true
    if (matched !== undefined) {
      if (matched.verdict === 'deny') return { verdict: 'deny', rule: matched.rule, reason: refusal(matched.rule) }
      if (matched.verdict === 'ask') {
        if (dontAsk) return { verdict: 'deny', rule: matched.rule, reason: askDeniedInDontAsk(matched.rule) }
        return { verdict: 'ask', rule: matched.rule, reason: askReason(matched.rule) }
      }
      return { verdict: 'allow', rule: matched.rule }
    }
    if (dontAsk && options?.wouldAsk === true) return { verdict: 'deny', reason: dontAskRefusal }
    return { verdict: 'allow' }
  })

/** Rules matched against one call. */
export class PolicyMatch {
  static readonly patternProblem = patternProblem
  static readonly refusal = refusal
  static readonly askReason = askReason
  static readonly dontAskRefusal = dontAskRefusal
  static readonly toolNameOf = toolNameOf
  static readonly decide = decide
}
