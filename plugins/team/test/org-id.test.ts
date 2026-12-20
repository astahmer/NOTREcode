import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { orgIdOf } from '../src/plugin.ts'

/**
 * M43: a team's organization id names the whole team id, owner included. The last segment alone is a uuid its owner
 * picks, so another owner reusing it would keep the first team's organization from being recorded on an installation in both.
 */
describe('the organization id of a team (M43)', () => {
  it.effect('differs for two teams whose ids end alike, and is the same on every installation', () =>
    Effect.gen(function* () {
      const ours = yield* orgIdOf('notre://did:key:zOwner/team/3f2a9c1e-0000-4000-8000-000000000001')
      const theirs = yield* orgIdOf('notre://did:key:zMallory/team/3f2a9c1e-0000-4000-8000-000000000001')
      assert.notStrictEqual(ours, theirs)
      assert.strictEqual(yield* orgIdOf('notre://did:key:zOwner/team/3f2a9c1e-0000-4000-8000-000000000001'), ours)
      // Still readable: the team's own segment, then a digest of the whole id; and still an organization id.
      assert.match(ours, /^team-3f2a9c1e-0000-4000-8000-000000000001-[0-9a-f]{12}$/u)
      assert.match(yield* orgIdOf(`notre://did:key:zOwner/team/${'Ab_'.repeat(40)}`), /^[a-z0-9][a-z0-9._-]{0,63}$/u)
    }),
  )
})
