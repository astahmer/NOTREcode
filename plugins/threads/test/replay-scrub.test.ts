import { assert, describe, it } from '@effect/vitest'
import type { ReplayMarker } from '@notrecode/threads/contracts'
import { Scrub } from '@notrecode/threads/web/scrub'

const minute = 60_000

const marker = (id: string, fields: Partial<ReplayMarker> & { readonly at: number }): ReplayMarker => ({
  id,
  kind: 'turn',
  seq: 1,
  endAt: null,
  actor: 'alice',
  actorKind: 'human',
  label: id,
  files: [],
  failed: false,
  callId: null,
  ...fields,
})

const markers: ReadonlyArray<ReplayMarker> = [
  marker('ask', { at: 0, seq: 1 }),
  marker('edit', { at: 1 * minute, seq: 2, kind: 'edit', actor: 'claude', actorKind: 'agent', files: ['src/a.ts'], callId: 'c1', endAt: 2 * minute }),
  // Three idle hours, nothing running: one band.
  marker('later', { at: 3 * 60 * minute, seq: 3 }),
  marker('run', { at: 3 * 60 * minute + minute, seq: 4, kind: 'tool', actor: 'claude', actorKind: 'agent', callId: 'c2', endAt: 6 * 60 * minute }),
  // Long, but a tool ran the whole time: never a band.
  marker('end', { at: 6 * 60 * minute, seq: 5, kind: 'edit', actor: 'claude', actorKind: 'agent', files: ['README.md'], callId: 'c3' }),
]

describe('Scrub', () => {
  it('collapses an idle gap with nothing running into one band labelled with its real length, and keeps gaps a span covers', () => {
    const rail = Scrub.rail({ markers, skipIdle: true })
    assert.deepStrictEqual(
      rail.bands.map(band => band.realMillis),
      [3 * 60 * minute - 2 * minute],
    )
    const at = (id: string) => rail.position(markers.find(each => each.id === id)?.at ?? 0)
    assert.isBelow(at('later') - at('edit'), 0.2, 'three idle hours take a band, not most of the rail')
    assert.isAbove(at('end') - at('run'), 0.5, 'a running tool keeps its real width')
    const full = Scrub.rail({ markers, skipIdle: false })
    assert.deepStrictEqual(full.bands, [])
    assert.isAbove(full.position(markers[2]?.at ?? 0), 0.45)
  })

  it('seeks to the last shown marker at or before a point, and steps through the filtered ones only', () => {
    const rail = Scrub.rail({ markers, skipIdle: true })
    const point = (rail.position(markers[1]?.at ?? 0) + rail.position(markers[2]?.at ?? 0)) / 2
    assert.strictEqual(Scrub.seek({ markers, rail, fraction: point, filter: Scrub.noFilter })?.id, 'edit')
    assert.strictEqual(Scrub.seek({ markers, rail, fraction: 0, filter: Scrub.noFilter })?.id, 'ask')
    const edits = { actor: '', file: 'README.md' }
    assert.strictEqual(Scrub.seek({ markers, rail, fraction: point, filter: edits })?.id, 'end', 'nothing shown before: the first shown one')
    assert.strictEqual(Scrub.step({ markers, at: 'ask', by: 1, filter: Scrub.noFilter })?.id, 'edit')
    assert.strictEqual(Scrub.step({ markers, at: 'ask', by: 1, filter: { actor: 'alice', file: '' } })?.id, 'later')
    assert.strictEqual(Scrub.step({ markers, at: 'later', by: -1, filter: { actor: 'claude', file: '' } })?.id, 'edit')
    assert.isUndefined(Scrub.step({ markers, at: 'end', by: 1, filter: Scrub.noFilter }), 'nothing after the end')
  })

  it('names the people, agents and files a filter can pick, and zooms around a point without leaving the rail', () => {
    assert.deepStrictEqual(Scrub.actors(markers), ['alice', 'claude'])
    assert.deepStrictEqual(Scrub.files(markers), ['README.md', 'src/a.ts'])
    const zoomed = Scrub.zoom({ window: Scrub.fit, factor: 0.5, around: 1 })
    assert.closeTo(zoomed.to - zoomed.from, 0.5, 1e-9)
    assert.isAtMost(zoomed.to, 1)
    assert.closeTo(zoomed.from, 0.5, 1e-9, 'the point under the cursor stays where it was')
    assert.deepStrictEqual(Scrub.zoom({ window: zoomed, factor: 4, around: 0.5 }), Scrub.fit)
    assert.closeTo(Scrub.within(zoomed, 0.75), 0.5, 1e-9)
    assert.closeTo(Scrub.outside(zoomed, 0.5), 0.75, 1e-9)
  })
})
