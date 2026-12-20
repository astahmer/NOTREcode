import { assert, describe, it } from '@effect/vitest'
import { WorkstreamRepo } from '@notrecode/workstream'
import { WorkstreamFailure } from '../src/contracts.ts'

/**
 * A recap's `from` is a revset fragment (`readWindow`, `sync`), so text the caller passes reaches `jj log` as code. A bare
 * ISO date is not a revision, and `2026-12-20T00:50:00Z` unquoted parses `:` as an operator: jj answers `Revision
 * \`2026-12-19\` doesn't exist` or `\`:\` is not an infix operator`. A date becomes its own `committer_date(before:…)`
 * window; anything else stays a symbol (tag, bookmark, commit id, `trunk()`) with its name quoted, and is never spliced in
 * as an expression. Each expected form below is one `jj log -r` accepts (jj 0.48).
 */
describe('WorkstreamRepo.revsetOf', () => {
  it('turns a bare date into the commits before it', () => {
    assert.strictEqual(
      WorkstreamRepo.revsetOf({ revision: '2026-12-20T00:50:00Z' }),
      'committer_date(before:"2026-12-20T00:50:00Z")',
      '`:` inside the quotes is the date, not an infix operator',
    )
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: '2026-12-19' }), 'committer_date(before:"2026-12-19")')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: '2026-12-20 00:50:00' }), 'committer_date(before:"2026-12-20 00:50:00")')
  })

  it('keeps a revision a symbol, quoting only its name, so no text becomes an operator', () => {
    // jj resolves `"main"@origin` and refuses `"main@origin"`: the name is what gets quoted, the `@` tail is syntax.
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'main@origin' }), '"main"@origin', 'a remote bookmark')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'main@' }), '"main"@', "a workspace's working copy")
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'main@-' }), '"main@-"', 'an operator on one stays a quoted name')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'main' }), '"main"', 'a bookmark or tag still resolves')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'docs/notes' }), '"docs/notes"', 'a slash is part of the name')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'cli-v0.1.0' }), '"cli-v0.1.0"')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'v1.2.0' }), '"v1.2.0"', 'a dot is not an operator inside the quotes')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'abc123' }), '"abc123"')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'main..@' }), '"main..@"', 'an operator inside the quotes is a name, not a revset')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'a "quoted" rev' }), '"a \\"quoted\\" rev"')
  })

  it('passes @ and the trunk alias through, because quoting erases them', () => {
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: '@' }), '@', '`"@"` is a revision nobody has')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: 'trunk()' }), 'trunk()', 'the alias the default tip names')
    assert.strictEqual(WorkstreamRepo.revsetOf({ revision: '@-' }), '"@-"', 'anything else with an operator in it is a quoted name')
  })

  it('refuses text a revset cannot carry, naming what to pass instead', () => {
    for (const revision of ['   ', 'x\ny']) {
      const outcome = WorkstreamRepo.revsetOf({ revision })
      assert.ok(outcome instanceof WorkstreamFailure, `${JSON.stringify(revision)} is refused`)
      assert.match(outcome.message, /^the window start /u, `${JSON.stringify(revision)} is refused`)
      assert.strictEqual(outcome.hint.split('(')[0]?.trim(), 'Pass a revision, a tag or an ISO date', `${JSON.stringify(revision)} is refused`)
    }
  })
})
