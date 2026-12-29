import { assert, describe, it } from '@effect/vitest'
import { GitRemote } from '@notrecode/runtime-contracts/git-remote'

describe('git remotes read from text', () => {
  it('reads the host and path of every form git accepts', () => {
    for (const url of [
      'git@github.com:acme/NOTREcode.git',
      'ssh://git@github.com:22/acme/NOTREcode.git',
      'https://GitHub.com/acme/NOTREcode/',
      'https://user@github.com/acme/NOTREcode.git',
    ])
      assert.deepStrictEqual(GitRemote.parse(url), { host: 'github.com', path: 'acme/NOTREcode' }, url)
    assert.isUndefined(GitRemote.parse('nowhere'))
  })

  it('lists the first URL of each remote in a config file, and no other section’s', () => {
    const config = ['[core]', '\turl = no', '[remote "origin"]', '\turl = one', '\turl = two', '\tfetch = +refs', '[branch "main"]', '\turl = no'].join('\n')
    assert.deepStrictEqual(GitRemote.inConfig(config), [{ name: 'origin', url: 'one' }])
  })

  it('reads the fetch URL of origin in jj’s list, without the push URL jj appends when it differs', () => {
    assert.strictEqual(GitRemote.originInJjList('fork https://a.test/x/y\norigin https://a.test/o/r (push: DISABLED)\n'), 'https://a.test/o/r')
    assert.strictEqual(GitRemote.originInJjList('origin git@a.test:o/r.git\n'), 'git@a.test:o/r.git')
    assert.isUndefined(GitRemote.originInJjList('fork https://a.test/x/y\n'))
    assert.isUndefined(GitRemote.originInJjList(''))
  })
})
