import { assert, describe, it } from '@effect/vitest'
import { parseArgs, remoteCommand } from '../sweep-hosts.ts'

const errorOf = (args: ReadonlyArray<string>): string => {
  const parsed = parseArgs(args)
  return parsed.ok ? '' : parsed.error
}

describe('sweep-hosts', () => {
  it('reads repeated hosts and the default checkout', () => {
    assert.deepStrictEqual(parseArgs(['--host', 'a', '--host', 'u@b']), { ok: true, hosts: ['a', 'u@b'], checkout: 'fleet/wt/_lander-main' })
    assert.deepStrictEqual(parseArgs(['--checkout', 'x/main', '--host', 'a']), { ok: true, hosts: ['a'], checkout: 'x/main' })
  })

  it('refuses no host, an unknown flag, a missing value and a checkout that could escape the quotes or $HOME', () => {
    assert.match(errorOf([]), /usage/u)
    assert.match(errorOf(['--hots', 'a']), /unknown flag/u)
    assert.match(errorOf(['--host']), /needs a value/u)
    assert.match(errorOf(['--host', '--checkout']), /needs a value/u)
    assert.match(errorOf(['--host', 'a', '--checkout', 'x"; rm -rf ~; "']), /not a plain relative path/u)
    assert.match(errorOf(['--host', 'a', '--checkout', '../../etc']), /not a plain relative path/u)
  })

  it('runs the versioned sweep from the host checkout', () => {
    assert.strictEqual(
      remoteCommand('fleet/wt/_lander-main'),
      'PATH="$HOME/.nix-profile/bin:$PATH" node "$HOME/fleet/wt/_lander-main/tooling/fleet-lead/sweep-remote.ts"',
    )
  })
})
