import { assert, describe, it } from '@effect/vitest'
import { ForkRules } from '../src/fork-rules.ts'

/**
 * Owner round 26 (item 5): notrecode knows when it runs from a fork (GitHub's fork model: origin is yours, upstream is
 * theirs), groups what upstream landed as a changelog, and suggests a sync after a release, a security fix or enough
 * change a person can sees.
 */
const upstreamUrl = 'https://github.com/astahmer/notrecode.git'

describe('fork-sync: what the checkout is', () => {
  it('reads the same repository through https, ssh and scp-like urls', () => {
    assert.strictEqual(ForkRules.repositoryOf('git@github.com:Astahmer/notrecode.git'), 'github.com/astahmer/notrecode')
    assert.strictEqual(ForkRules.repositoryOf('https://github.com/astahmer/notrecode/'), 'github.com/astahmer/notrecode')
    assert.strictEqual(ForkRules.repositoryOf('ssh://git@github.com/astahmer/notrecode.git'), 'github.com/astahmer/notrecode')
  })

  it('is a fork with an upstream remote beside its own, or with an origin elsewhere', () => {
    const both = ForkRules.classify({
      remotes: [
        { name: 'origin', url: 'git@github.com:ada/notrecode.git' },
        { name: 'upstream', url: upstreamUrl },
      ],
      upstreamRemote: 'upstream',
      upstreamUrl,
    })
    assert.deepStrictEqual(both, { kind: 'fork', remote: 'upstream', present: true })
    const missing = ForkRules.classify({ remotes: [{ name: 'origin', url: 'git@github.com:ada/notrecode.git' }], upstreamRemote: 'upstream', upstreamUrl })
    assert.deepStrictEqual(missing, { kind: 'fork', remote: 'upstream', present: false })
  })

  it('is a clone when origin is upstream, and local with no remote', () => {
    const clone = ForkRules.classify({ remotes: [{ name: 'origin', url: 'git@github.com:astahmer/notrecode.git' }], upstreamRemote: 'upstream', upstreamUrl })
    assert.deepStrictEqual(clone, { kind: 'clone', remote: 'origin', present: true })
    assert.strictEqual(ForkRules.classify({ remotes: [], upstreamRemote: 'upstream', upstreamUrl }).kind, 'local')
  })
})

describe('fork-sync: the changelog', () => {
  it('groups Conventional Commits, a security fix first', () => {
    assert.deepStrictEqual(ForkRules.kindOf('feat(web): tabs'), { kind: 'feat', visible: true })
    assert.deepStrictEqual(ForkRules.kindOf('fix(security): escape paths'), { kind: 'security', visible: true })
    assert.deepStrictEqual(ForkRules.kindOf('fix: bump undici for CVE-2026-1234'), { kind: 'security', visible: true })
    assert.deepStrictEqual(ForkRules.kindOf('docs: readme'), { kind: 'other', visible: false })
    assert.deepStrictEqual(ForkRules.kindOf('refactor!: rename the config'), { kind: 'other', visible: true })
    assert.deepStrictEqual(ForkRules.kindOf('Merge branch main'), { kind: 'other', visible: false })
  })

  it('counts only version tags as releases', () => {
    assert.deepStrictEqual(ForkRules.releases(['v0.4.0', 'nightly', '0.3.1-rc.1', 'land-42']), ['v0.4.0', '0.3.1-rc.1'])
  })
})

describe('fork-sync: when to sync', () => {
  const base = { behind: 12, releases: [], security: 0, userVisible: 3, onRelease: true, onSecurity: true, afterChanges: 10 }

  it('suggests nothing for a few changes', () => {
    assert.deepStrictEqual(ForkRules.suggest(base), [])
  })

  it('suggests a sync after a release, a security fix or enough change a person can sees', () => {
    assert.deepStrictEqual(
      ForkRules.suggest({ ...base, releases: ['v0.4.0', 'v0.3.2'], security: 1, userVisible: 10 }).map(reason => [reason.kind, reason.text]),
      [
        ['security', '1 security fix landed upstream'],
        ['release', 'Upstream released v0.4.0 and 1 more'],
        ['changes', '10 change a person can sees landed upstream'],
      ],
    )
  })

  it('honours each switch, and is never due while not behind', () => {
    assert.deepStrictEqual(
      ForkRules.suggest({ ...base, releases: ['v0.4.0'], security: 2, userVisible: 50, onRelease: false, onSecurity: false, afterChanges: 0 }),
      [],
    )
    assert.deepStrictEqual(ForkRules.suggest({ ...base, behind: 0, security: 2 }), [])
  })
})
