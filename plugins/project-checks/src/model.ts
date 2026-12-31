import type { CheckDefinition, CheckResult, CheckRun, DoneVerdict } from './contracts.ts'

/**
 * The decisions that need no I/O: what passing means, the one-line summary, whether a receipt still proves "done", and
 * the prompt that keeps a turn going. `verificationPrompt` and the freshness rule port `ProjectChecksModel` from
 * `@dshfiles/project-checks` 0.1.0 `src/core.ts` (MIT, astahmer/dshfiles).
 */

const passed = (results: ReadonlyArray<CheckResult>) => results.every(result => !result.required || result.status === 'passed')

const summary = (results: ReadonlyArray<CheckResult>) => {
  const ok = results.filter(result => result.status === 'passed').length
  const failing = results
    .filter(result => result.status !== 'passed')
    .map(result => `${result.label} ${result.status}${result.exitCode === null ? '' : ` (exit ${result.exitCode})`}`)
  return [`${ok}/${results.length} passed`, ...failing].join(' · ')
}

const refusedCwd = (input: { readonly check: CheckDefinition; readonly startedAt: number }): CheckResult => ({
  checkId: input.check.id,
  label: input.check.label ?? input.check.id,
  status: 'error',
  required: input.check.required ?? true,
  exitCode: null,
  startedAt: input.startedAt,
  durationMs: 0,
  output: `cwd ${input.check.cwd ?? '.'} leaves the workspace; use a folder under the workspace root.`,
  tests: null,
})

const freshness = (receiptRevision: string | null, currentRevision: string | null): DoneVerdict['freshness'] => {
  if (receiptRevision === null || currentRevision === null) return 'unknown'
  return receiptRevision === currentRevision ? 'current' : 'stale'
}

const runHint = (threadId: string | null) => `run \`notre checks run${threadId === null ? '' : ` --thread ${threadId}`}\``

/** Done when the newest receipt covered every required check, all of them passed, and the workspace has not moved since. */
const done = (input: {
  readonly declared: ReadonlyArray<CheckDefinition>
  readonly run: CheckRun | null
  readonly currentRevision: string | null
  readonly threadId: string | null
}): DoneVerdict => {
  if (input.declared.length === 0) return { done: true, freshness: 'unknown', reason: 'the project declares no checks', run: null }
  const run = input.run
  if (run === null) return { done: false, freshness: 'unknown', reason: `no check receipt yet; ${runHint(input.threadId)}`, run: null }
  const fresh = freshness(run.revision, input.currentRevision)
  const requiredNow = new Set(input.declared.filter(check => check.required ?? true).map(check => check.id))
  const missing = [...requiredNow].filter(id => !run.results.some(result => result.checkId === id))
  if (missing.length > 0) {
    // Say which of them the receipt left out because their paths did not change: that is a run to repeat without a
    // changed-path set, not a check nobody declared.
    const byPath = missing.filter(id => run.skipped.some(skip => skip.checkId === id && skip.reason === 'path'))
    const reason =
      byPath.length === 0
        ? `the last run skipped required checks ${missing.join(', ')}; ${runHint(input.threadId)}`
        : `the last run skipped required checks ${missing.join(', ')}: ${byPath.join(', ')} cover paths the run did not touch, so run them without changedPaths; ${runHint(input.threadId)}`
    return { done: false, freshness: fresh, reason, run }
  }
  const failing = run.results.filter(result => requiredNow.has(result.checkId) && result.status !== 'passed')
  if (failing.length > 0)
    return {
      done: false,
      freshness: fresh,
      reason: `${failing.map(result => `${result.label} ${result.status}`).join(', ')}; fix them, then ${runHint(input.threadId)}`,
      run,
    }
  if (fresh === 'stale')
    return { done: false, freshness: fresh, reason: `the workspace changed since the checks passed; ${runHint(input.threadId)} again`, run }
  return { done: true, freshness: fresh, reason: `${run.summary} at ${new Date(run.startedAt).toISOString()}`, run }
}

const verificationPrompt = (run: CheckRun) => {
  const failed = run.results
    .filter(result => result.required && result.status !== 'passed')
    .slice(0, 6)
    .map(result => {
      const tests = result.tests?.failures.slice(0, 3).map(failure => `${failure.file} > ${failure.name}: ${failure.message}`) ?? []
      return [`${result.label} (${result.status}${result.exitCode === null ? '' : `, exit ${result.exitCode}`})`, ...tests.map(line => `  - ${line}`)].join(
        '\n',
      )
    })
  return [
    'Project checks failed before this turn could stop:',
    ...failed,
    `Fix them, then finish again. Read the full output with checks_get { "runId": "${run.id}" }. Do not claim the work is done while these checks fail.`,
  ].join('\n')
}

export class ChecksModel {
  static readonly passed = passed
  static readonly summary = summary
  static readonly refusedCwd = refusedCwd
  static readonly freshness = freshness
  static readonly done = done
  static readonly verificationPrompt = verificationPrompt
}
