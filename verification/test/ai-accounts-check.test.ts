import { describe, expect, it } from '@effect/vitest'
import { AiAccountChecks, claudeDefaultAdopted, freshIsolation } from '../src/checks/ai-accounts.ts'

/**
 * plans/17 A1/A2/A3: the checks read the smoke's report (`plugins/ai-accounts/smoke.ts` prints one JSON array, one row
 * per account). Each check must read *its own* row, so a machine with both profiles set can no longer pass the Claude
 * check on a Codex reading, and the `fresh-*` rows must be read by a check of their own.
 */
const report = (rows: ReadonlyArray<unknown>) => JSON.stringify(rows, null, 2)

const quota = (state: 'known' | 'unknown', windows: ReadonlyArray<string> = []) => ({
  state,
  remainingPercent: state === 'known' ? 42 : null,
  exhausted: false,
  windows,
  extraUsageEnabled: null,
  reason: state === 'known' ? null : 'no plan windows',
})

const adopted = (kind: 'claude' | 'codex', state: 'known' | 'unknown' = 'known') => ({
  account: `adopted-${kind}`,
  status: 'authenticated (claude.ai)',
  quota: quota(state, ['session 12% used']),
})

const fresh = (kind: string, status: string) => ({ account: `fresh-${kind}`, status })

describe('ai-accounts quota verdict', () => {
  it('fails the claude check on a report whose only real reading is codex, and passes the codex one', () => {
    const stdout = report([adopted('codex')])
    const claude = AiAccountChecks.quotaVerdict('claude', stdout)
    expect(claude.status).toBe('failed')
    expect(claude.detail).toContain('adopted-claude')
    expect(AiAccountChecks.quotaVerdict('codex', stdout).status).toBe('passed')
  })

  it('fails its own row when that row is a failed read, even with the other kind known', () => {
    const stdout = report([adopted('codex'), { account: 'adopted-claude', status: 'authenticated (claude.ai)', quota: 'failed: AccountCliFailure' }])
    const claude = AiAccountChecks.quotaVerdict('claude', stdout)
    expect(claude.status).toBe('failed')
    expect(claude.detail).toContain('AccountCliFailure')
  })

  it('fails an unknown reading of its own row, and says which profile variable to check', () => {
    const claude = AiAccountChecks.quotaVerdict('claude', report([adopted('claude', 'unknown')]))
    expect(claude.status).toBe('failed')
    expect(claude.hint).toContain('NOTRECODE_SMOKE_CLAUDE_PROFILE')
    expect(AiAccountChecks.quotaVerdict('codex', report([adopted('codex', 'unknown')])).hint).toContain('NOTRECODE_SMOKE_CODEX_PROFILE')
  })

  it('names the missing row when the smoke never adopted that kind', () => {
    const codex = AiAccountChecks.quotaVerdict('codex', report([adopted('claude')]))
    expect(codex.status).toBe('failed')
    expect(codex.detail).toContain('adopted-codex')
    expect(codex.hint).toContain('NOTRECODE_SMOKE_CODEX_PROFILE')
  })

  it('never substring-matches: a log line that merely says "known" is not a report', () => {
    const claude = AiAccountChecks.quotaVerdict('claude', 'a log line: "state": "known" and "account": "adopted-claude"')
    expect(claude.status).toBe('failed')
    expect(claude.detail).toContain('JSON')
  })

  it('passes its own reading and quotes the windows it came with', () => {
    const claude = AiAccountChecks.quotaVerdict('claude', report([adopted('claude'), adopted('codex', 'unknown')]))
    expect(claude.status).toBe('passed')
    expect(claude.detail).toContain('claude')
    expect(claude.evidence).toContain('session 12% used')
  })
})

describe('ai-accounts fresh profile isolation verdict', () => {
  it('passes when every fresh profile answered signed out', () => {
    const verdict = AiAccountChecks.isolationVerdict(report(['claude', 'codex', 'opencode', 'copilot'].map(kind => fresh(kind, 'unauthenticated'))))
    expect(verdict.status).toBe('passed')
    expect(verdict.detail).toContain('4')
  })

  it('fails naming the profile that reached a login', () => {
    const verdict = AiAccountChecks.isolationVerdict(report([fresh('claude', 'unauthenticated'), fresh('opencode', 'authenticated (github-copilot)')]))
    expect(verdict.status).toBe('failed')
    expect(verdict.detail).toContain('fresh-opencode')
  })

  it('fails a fresh profile that answered anything but signed out, an unknown included', () => {
    const verdict = AiAccountChecks.isolationVerdict(report([fresh('claude', 'unknown')]))
    expect(verdict.status).toBe('failed')
    expect(verdict.detail).toContain('fresh-claude')
    expect(verdict.detail).toContain('unknown')
  })

  it('reads only the rows it saw: a CLI that is not installed is not a failure', () => {
    const verdict = AiAccountChecks.isolationVerdict(report([fresh('claude', 'unauthenticated'), fresh('codex', 'failed: CliUnavailable')]))
    expect(verdict.status).toBe('passed')
    expect(verdict.detail).toContain('claude')
    expect(verdict.detail).toContain('codex')
  })

  it('skips with the reason when no subscription CLI is on PATH', () => {
    const verdict = AiAccountChecks.isolationVerdict(report(['claude', 'codex', 'opencode', 'copilot'].map(kind => fresh(kind, 'failed: CliUnavailable'))))
    expect(verdict.status).toBe('skipped')
    expect(verdict.detail).toContain('PATH')
  })

  it('fails when the smoke reported no fresh row at all', () => {
    const verdict = AiAccountChecks.isolationVerdict('[]')
    expect(verdict.status).toBe('failed')
  })
})

describe('ai-accounts adopted default verdict', () => {
  it('passes a default profile the CLI reports as signed in', () => {
    const verdict = AiAccountChecks.defaultAdoptedVerdict(report([{ account: 'claude-default', status: 'authenticated (claude.ai)' }]))
    expect(verdict.status).toBe('passed')
  })

  it('fails a default profile the CLI reports as signed out, with the command that signs it in', () => {
    const verdict = AiAccountChecks.defaultAdoptedVerdict(report([{ account: 'claude-default', status: 'unauthenticated (no method)' }]))
    expect(verdict.status).toBe('failed')
    expect(verdict.detail).toContain('unauthenticated')
    expect(verdict.hint).toContain('notre accounts sign-in claude-default')
  })

  it('fails when this machine has no Claude Code profile to adopt, and says how to make one', () => {
    const verdict = AiAccountChecks.defaultAdoptedVerdict(report([{ account: 'claude-default', status: 'absent' }]))
    expect(verdict.status).toBe('failed')
    expect(verdict.hint).toContain('claude')
  })

  it('fails when the report has no adopted default row (the smoke ran without the adopt branch)', () => {
    const verdict = AiAccountChecks.defaultAdoptedVerdict(report([fresh('claude', 'unauthenticated')]))
    expect(verdict.status).toBe('failed')
    expect(verdict.detail).toContain('claude-default')
  })
})

describe('ai-accounts checks', () => {
  it('keeps the fresh-profile check free and profile-independent: it reads only profiles notrecode creates', () => {
    expect(freshIsolation.id).toBe('ai-accounts/fresh-isolation')
    expect(freshIsolation.cost).toBe('none')
    expect(freshIsolation.ledger).toBe('A1')
    expect(freshIsolation.requires.env).toBeUndefined()
  })

  it('needs a signed-in Claude Code and macOS for the adopted-default read, and spends nothing either way', () => {
    expect(claudeDefaultAdopted.id).toBe('ai-accounts/claude-default-adopted')
    expect(claudeDefaultAdopted.cost).toBe('none')
    expect(claudeDefaultAdopted.ledger).toBe('ON1')
    expect(claudeDefaultAdopted.requires.binaries).toEqual(['claude'])
    expect(claudeDefaultAdopted.requires.platforms).toEqual(['darwin'])
    expect(claudeDefaultAdopted.requires.env).toBeUndefined()
  })
})
