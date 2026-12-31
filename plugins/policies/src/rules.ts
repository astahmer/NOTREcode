import { compilePattern } from '@notrecode/kernel/pattern'
import type { PatternTest } from '@notrecode/kernel/pattern-sync'
import { Effect, type Schema } from 'effect'
import type { PolicyRule } from './contracts.ts'

/**
 * Ported from `@dshfiles/policies` 0.1.0 `src/policies.ts` (MIT): the tool glob, the argument pattern, fail-closed
 * compilation and the refusal text. Delta: a rule names a notrecode operation id or the agent tool name derived from it
 * (`shell.run` or `shell_run`), and the refusal points at notrecode's commands instead of DSH Settings.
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

/** The first enabled rule that denies this call. A rule whose pattern does not compile denies every call of its tool: a policy fails closed. */
const denying = Effect.fnUntraced(function* (rules: ReadonlyArray<PolicyRule>, call: { readonly tool: string; readonly input: Schema.Json }) {
  const toolName = toolNameOf(call.tool)
  let serialized: string | undefined
  for (const rule of rules) {
    if (!rule.enabled) continue
    const denied = yield* Effect.gen(function* () {
      const operation = yield* compiled(toolPattern(rule.tool))
      if (!operation.test(call.tool)) {
        const tool = yield* compiled(toolPattern(toolGlobOf(rule.tool)))
        if (!tool.test(toolName)) return undefined
      }
      if (rule.match === '') return rule
      serialized ??= serialize(call.input)
      const pattern = yield* compiled(rule.match)

      return pattern.test(serialized) ? rule : undefined
    }).pipe(
      Effect.catch(error => Effect.succeed({ ...rule, reason: `${error.message} ${error.hint}` })),
      Effect.catchDefect(() => Effect.succeed({ ...rule, reason: 'The pattern could not run. Check the policy and simplify its pattern.' })),
    )
    if (denied !== undefined) return denied
  }

  return undefined
})

const refusal = (rule: PolicyRule): string =>
  `Denied by policy “${rule.name}”${rule.reason === '' ? '' : `: ${rule.reason}`}. Policies are fixed by a person (\`notre policies list\`); no approval or retry can allow this call, so choose another approach or ask a person to change the policy.`

/** Deny rules matched against one call. */
export class PolicyMatch {
  static readonly patternProblem = patternProblem
  static readonly denying = denying
  static readonly refusal = refusal
}
