import { assert, it } from '@effect/vitest'
import { teamBuiltin } from '../src/builtin.ts'

it('team requires the plugins its visibility calls', () => {
  assert.includeMembers([...teamBuiltin.manifest.requires.plugins], ['threads', 'members', 'federation'])
})
