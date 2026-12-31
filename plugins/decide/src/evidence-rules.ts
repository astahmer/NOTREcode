/**
 * `decide.rules`: the deterministic layer in front of Jev and the judge turn. A rule reads the evidence the caller
 * passed and decides only when it can prove the answer — a declared check's exit code, or a receipt marked stale that
 * proves nothing. Anything else abstains, so the chain falls through to Jev and then, when `modelFallback` is on, to
 * the judge turn. Off by default: turning it on changes which answers come from a model.
 */
export type RuleRead =
  | { readonly _tag: 'Verdict'; readonly verdict: 'pass' | 'fail'; readonly reason: string; readonly rule: 'exit-code' }
  | { readonly _tag: 'Abstain'; readonly reason: string }

const exitCode = /\bexit(?:\s+code)?\s*[:=]?\s*(-?\d+)\b/giu
const staleReceipt = /\bstale\b/iu

/**
 * Reads the evidence as a set of declared checks and their exit codes: every code 0 is a pass, any other code is a
 * fail. No exit code at all, or evidence that marks a receipt stale, abstains — the layer never guesses a pass from
 * prose, and never contradicts a receipt that no longer describes the tree.
 */
export const readRules = (input: { readonly criteria: string; readonly evidence?: string | undefined }): RuleRead => {
  const evidence = input.evidence?.trim() ?? ''
  if (evidence === '') return { _tag: 'Abstain', reason: 'the caller passed no evidence' }
  if (staleReceipt.test(evidence)) return { _tag: 'Abstain', reason: 'the evidence marks a receipt outdated, which proves nothing' }
  const codes = Array.from(evidence.matchAll(exitCode), match => Number(match[1]))
  if (codes.length === 0) return { _tag: 'Abstain', reason: 'the evidence declares no exit code' }
  const failed = codes.filter(code => code !== 0)
  if (failed.length > 0)
    return {
      _tag: 'Verdict',
      verdict: 'fail',
      rule: 'exit-code',
      reason: `${failed.length} declared check${failed.length === 1 ? '' : 's'} exited ${failed.join(', ')}, so the work is not done`,
    }
  return {
    _tag: 'Verdict',
    verdict: 'pass',
    rule: 'exit-code',
    reason: `every declared check exited 0 (${codes.length} check${codes.length === 1 ? '' : 's'}), as the criteria require`,
  }
}
