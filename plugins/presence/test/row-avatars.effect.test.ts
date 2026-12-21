import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { RowWatcher, ThreadPresence } from '../src/contracts/views.ts'
import { rowAvatars } from '../src/ui-metadata.ts'
import { Configure, ResolveColors, RowAvatarsMessage, RowAvatarsNoDeps } from '../src/ui/row-avatars.ts'

/**
 * Who else is on a thread, on its row in the thread list (M11): the header's avatars at the row's scale, a person's
 * circle in their profile colour with their initials, an agent's square with its glyph, at most three and a "+N". The
 * server side (the reader's readable threads only, never a hidden person) is proved in `overview.test.ts`.
 */

const person = (participant: string, name: string): RowWatcher => ({ participant, kind: 'human', name, agent: null })
const ada = person('ada', 'Ada Lovelace')
const bea = person('bea', 'Bea')
const coder: RowWatcher = { participant: 'run:r1', kind: 'agent', name: null, agent: { id: 'coder', name: 'notrecode', glyph: '', tone: 2 } }

const row = (watchers: ReadonlyArray<RowWatcher>, watching = watchers.length): ThreadPresence => ({ thread: 't1', watching, watchers })

const avatars = Locator.attr('data-presence', 'row')
const tile = (participant: string) => Locator.attr('data-watcher', participant)
const extra = Locator.attr('data-part', 'presence-extra')

/** The row's part of the shared `presence.overview`, keyed by its thread. */
const overview = Subscription.keyOf('presence-row', 't1')

describe('the presence row avatars', () => {
  it('is a thread.row.badges item the page loads from the presence package', () => {
    assert.deepStrictEqual(rowAvatars, {
      _tag: 'SlotItem',
      plugin: 'presence',
      slot: 'thread.row.badges',
      id: 'presence.row-avatars',
      title: 'Who is here',
      source: { _tag: 'Island', module: '@notrecode/presence/ui/row-avatars' },
    })
  })

  it.effect('draws each person in their profile colour and an agent as its square, named for the reader', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowAvatarsNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, RowAvatarsMessage.Configured({ threadId: 't1' }))
      // Nobody else is here: the row draws nothing at all.
      s.expect(avatars).toBeAbsent()
      s.subscription(overview, RowAvatarsMessage.Received({ presence: row([ada, coder]) }))
      s.expect(tile('ada')).toHaveText('A')
      s.expect(tile('ada')).toHaveAttribute('data-shape', 'circle')
      s.expect(tile('run:r1')).toHaveAttribute('data-shape', 'square')
      s.expect(tile('run:r1')).toHaveText('N')
      s.expect(avatars).toHaveAttribute('aria-label', 'Here: Ada Lovelace and notrecode')
      // Each face's colour is asked once, then painted.
      s.expectHas(ResolveColors.make({ ids: ['ada', 'run:r1'] })).resolve(ResolveColors, RowAvatarsMessage.Colored({ colors: { ada: 'green' } }))
      s.expect(tile('ada')).toHaveAttribute('data-color', 'green')
      s.subscription(overview, RowAvatarsMessage.Received({ presence: row([bea, ada, coder]) }))
      s.expectHas(ResolveColors.make({ ids: ['bea'] })).resolve(ResolveColors, RowAvatarsMessage.Colored({ colors: { bea: 'cobalt' } }))
      s.expect(tile('bea')).toHaveAttribute('data-color', 'cobalt')
      // Everyone left: the row is quiet again.
      s.subscription(overview, RowAvatarsMessage.Received({ presence: null }))
      s.expect(avatars).toBeAbsent()
    }),
  )

  it.effect('marks whoever types with a still dot, first among the faces, and says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowAvatarsNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, RowAvatarsMessage.Configured({ threadId: 't1' }))
      s.subscription(overview, RowAvatarsMessage.Received({ presence: { ...row([{ ...bea, typing: true }, ada]), typing: 1 } }))
      s.expectHas(ResolveColors.make({ ids: ['bea', 'ada'] })).resolve(ResolveColors, RowAvatarsMessage.Colored({ colors: {} }))
      s.expect(tile('bea')).toHaveAttribute('data-typing', 'on')
      s.expect(Locator.attr('data-part', 'presence-typing')).toHaveCount(1)
      s.expect(Locator.attr('data-typing', 'on')).toHaveCount(1)
      s.expect(avatars).toHaveAttribute('aria-label', 'Here: Bea and Ada Lovelace; Bea is typing…')
      // The flag lapsed: the face stays, the dot goes.
      s.subscription(overview, RowAvatarsMessage.Received({ presence: row([bea, ada]) }))
      s.expect(Locator.attr('data-part', 'presence-typing')).toBeAbsent()
      s.expect(avatars).toHaveAttribute('aria-label', 'Here: Bea and Ada Lovelace')
    }),
  )

  it.effect('caps the row at three faces and counts the rest', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowAvatarsNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, RowAvatarsMessage.Configured({ threadId: 't1' }))
      s.subscription(overview, RowAvatarsMessage.Received({ presence: row([ada, bea, coder], 5) }))
      s.expectHas(ResolveColors.make({ ids: ['ada', 'bea', 'run:r1'] })).resolve(ResolveColors, RowAvatarsMessage.Colored({ colors: {} }))
      s.expect(extra).toHaveText('+2')
      s.expect(avatars).toHaveAttribute('aria-label', 'Here: Ada Lovelace, Bea, notrecode and 2 more')
    }),
  )
})

// M35: a subagent run on a row wears its lead's face (its letter) and says via whom; both name the lead's identity.
describe('a subagent on a thread row', () => {
  it.effect('wears its lead’s face and reads "<name> via <lead>"', () =>
    Effect.gen(function* () {
      const identity = 'agent:didi@did:key:z6Mkinstall'
      const scout: RowWatcher = {
        participant: 'run:r-scout',
        kind: 'agent',
        name: 'Scout',
        agent: { id: 'scout', name: 'Scout', glyph: '', tone: null, identity, via: { id: 'didi', name: 'Didi' } },
      }
      const s = yield* HtmlScene.make(RowAvatarsNoDeps, {})
      s.expectHas(Configure.make()).resolve(Configure, RowAvatarsMessage.Configured({ threadId: 't1' }))
      s.subscription(overview, RowAvatarsMessage.Received({ presence: row([scout]) }))
      s.expect(tile('run:r-scout')).toHaveText('D')
      s.expect(tile('run:r-scout')).toHaveAttribute('data-agent-identity', identity)
      s.expect(avatars).toHaveAttribute('aria-label', 'Here: Scout via Didi')
      s.expectHas(ResolveColors.make({ ids: ['run:r-scout'] })).resolve(ResolveColors, RowAvatarsMessage.Colored({ colors: {} }))
    }),
  )
})
