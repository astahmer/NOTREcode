import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { CouncilRound } from '../round.ts'

/**
 * A council round counts only when every seat could do its job (.agents/skills/ask-council/SKILL.md):
 * a visual seat saw real pictures, not links or a text description; every answer is more than a preamble; at least two
 * providers sat, a visual round with an Opus seat; the median is taken over the seats that qualified, each read from its
 * `MEDIAN <n>` line.
 */

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 64 }, () => 0)])
const answer = (score: string) => `${'The phone list reads well; the header repeats the tab. '.repeat(8)}\nMEDIAN ${score}\n`

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'council-round-' })
  yield* fs.writeFile(path.join(root, 'a-1280.png'), png)
  yield* fs.writeFile(path.join(root, 'b-1280.png'), png)
  yield* fs.writeFileString(path.join(root, 'notes.png'), 'see https://example.com/shot.png')
  yield* fs.writeFileString(path.join(root, 'opus.out'), answer('7'))
  yield* fs.writeFileString(path.join(root, 'sol.out'), answer('8'))
  yield* fs.writeFileString(path.join(root, 'flash.out'), answer('8.5'))
  yield* fs.writeFileString(path.join(root, 'empty.out'), 'OUGABOUGA. Me look now.')

  return root
})

const seat = (name: string, provider: string, images: ReadonlyArray<string>, file = `${name}.out`) => ({ name, provider, images, answer: file })

describe('council round', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('a visual round with three providers who saw the pictures is valid, median over the seats', () =>
      Effect.gen(function* () {
        const root = yield* scratch
        const verdict = yield* CouncilRound.check(root, {
          kind: 'visual',
          seats: [
            seat('opus', 'claude', ['a-1280.png', 'b-1280.png']),
            seat('sol', 'codex', ['a-1280.png', 'b-1280.png']),
            seat('flash', 'opencode', ['a-1280.png', 'b-1280.png']),
          ],
        })
        assert.deepStrictEqual(verdict.refusals, [])
        assert.strictEqual(verdict.median, 8)
        assert.deepStrictEqual(
          verdict.seats.map(row => [row.name, row.score]),
          [
            ['opus', 7],
            ['sol', 8],
            ['flash', 8.5],
          ],
        )
      }).pipe(Effect.scoped),
    )

    it.effect('a visual seat with no picture, a link or a non-image is refused', () =>
      Effect.gen(function* () {
        const root = yield* scratch
        const verdict = yield* CouncilRound.check(root, {
          kind: 'visual',
          seats: [
            seat('opus', 'claude', ['a-1280.png']),
            seat('sol', 'codex', ['https://example.com/reference.png']),
            seat('flash', 'opencode', []),
            seat('vibe', 'mistral', ['notes.png'], 'sol.out'),
          ],
        })
        assert.deepStrictEqual(verdict.refusals, [
          'sol: https://example.com/reference.png is a link; attach the picture itself',
          'flash: no picture attached; a visual seat that sees no pixels does not vote',
          'vibe: notes.png is not a PNG, JPEG, WebP or GIF picture',
          'only one provider (claude) answered: a council needs at least two',
        ])
      }).pipe(Effect.scoped),
    )

    it.effect('an empty or preamble-only answer is a failed seat, never a score', () =>
      Effect.gen(function* () {
        const root = yield* scratch
        const verdict = yield* CouncilRound.check(root, {
          kind: 'decision',
          seats: [seat('opus', 'claude', []), seat('sol', 'codex', [], 'empty.out'), seat('flash', 'opencode', [], 'missing.out')],
        })
        assert.deepStrictEqual(verdict.refusals, [
          'sol: empty.out is 23 bytes, a preamble or nothing: retry the seat once, then record it as failed',
          'flash: missing.out does not exist',
          'only one provider (claude) answered: a council needs at least two',
        ])
        assert.strictEqual(verdict.median, 7)
      }).pipe(Effect.scoped),
    )

    it.effect('one provider is not a council, and a visual round needs its Opus seat', () =>
      Effect.gen(function* () {
        const root = yield* scratch
        const verdict = yield* CouncilRound.check(root, {
          kind: 'visual',
          seats: [seat('flash-mathias', 'opencode', ['a-1280.png'], 'flash.out'), seat('flash-mine', 'opencode', ['b-1280.png'], 'sol.out')],
        })
        assert.deepStrictEqual(verdict.refusals, [
          'only one provider (opencode) answered: a council needs at least two',
          'no Claude Opus seat answered: every visual council has one (helper rule 29)',
        ])
      }).pipe(Effect.scoped),
    )
  })

  it('refuses a round folder in the system temp dir and keeps one in the repository .tmp', () => {
    const tempRoots = ['/private/var/folders/xy/T', '/private/tmp']
    assert.strictEqual(
      CouncilRound.placementRefusal({ root: '/private/tmp/council-r3', tempRoots }),
      "/private/tmp/council-r3 is under the system temp dir: move the round to the repository's .tmp/<topic>/<date>/",
    )
    assert.isDefined(CouncilRound.placementRefusal({ root: '/private/var/folders/xy/T', tempRoots }))
    assert.isUndefined(CouncilRound.placementRefusal({ root: '/Users/me/dev/repo/.tmp/council/2026-12-18', tempRoots }))
    assert.isUndefined(CouncilRound.placementRefusal({ root: '/private/tmpfiles/round', tempRoots }))
  })

  it('reads a seat score from MEDIAN, then overall, then the last n/10', () => {
    assert.strictEqual(CouncilRound.scoreOf('pair 1: 6/10\npair 2: 8/10\nMEDIAN 7.5'), 7.5)
    assert.strictEqual(CouncilRound.scoreOf('PAIR1 y1 overall=8 | x1 overall=6.5'), 6.5)
    assert.strictEqual(CouncilRound.scoreOf('first 6/10, then **8 / 10**'), 8)
    assert.strictEqual(CouncilRound.scoreOf('no number here'), undefined)
  })
})
