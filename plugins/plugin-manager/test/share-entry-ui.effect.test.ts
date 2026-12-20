// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { SharingStatus } from '../src/contracts.ts'
import { CheckSharing, ShareEntryMessage, shareEntryComponent, StartSharing } from '../src/ui/share-entry.ts'

/**
 * Share on a solo home (multiplayer M34): the thread header's Share while the people plugins are off. A press says what
 * sharing turns on before anything changes; Turn on sharing is the only write, Cancel none.
 */

const solo: SharingStatus = {
  on: false,
  reason: 'solo',
  summary: 'Solo: only you use this installation',
  adds: [
    { id: 'members', name: 'Members', description: 'Organizations, members and who may open each thread.' },
    { id: 'invites', name: 'Invitations', description: 'Invite a person to a thread.' },
  ],
  mode: 'solo',
  profile: null,
  holds: [],
}

/** The kit's Popover is a child a scene does not run: its press on Share is the open it asks for. */
const pressed = PopoverEvents.RequestedOpen({ triggerId: 'share-entry-open', reason: 'trigger-press' })

const part = (name: string) => Locator.attr('data-share-entry', name)

describe('Share on a solo home', () => {
  it.effect('draws nothing until the read answers, nor on a home that already shares', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareEntryComponent, {})
      s.expectHas(CheckSharing.make())
      s.expect(part('open')).toBeAbsent().resolve(CheckSharing, ShareEntryMessage.Hidden()).expect(part('open')).toBeAbsent()
    }),
  )

  it.effect('a press lists what sharing turns on; Cancel writes nothing, Turn on sharing starts it and steps aside', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareEntryComponent, {})
      s.resolve(CheckSharing, ShareEntryMessage.Solo({ status: solo }))
        .expect(part('open'))
        .toHaveText('Share')
      s.childEmit(Popover, 'share-entry', pressed)
      s.expect(Locator.inside(part('adds'), Locator.tag('li')))
        .toHaveCount(2)
        .expect(Locator.inside(part('adds'), Locator.text('Invitations', { exact: true })))
        .toExist()
        .click(part('cancel'))
        .expect(part('sheet'))
        .toBeAbsent()
      s.childEmit(Popover, 'share-entry', pressed)
      s.click(part('start')).expectExact(StartSharing.make()).resolve(StartSharing, ShareEntryMessage.Started()).expect(part('open')).toBeAbsent()
    }),
  )

  it.effect('a refused start keeps the sheet open with the reason', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareEntryComponent, {})
      s.resolve(CheckSharing, ShareEntryMessage.Solo({ status: solo }))
      s.childEmit(Popover, 'share-entry', pressed)
      s.click(part('start'))
        .resolve(StartSharing, ShareEntryMessage.Failed({ message: 'the configuration could not be written' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('the configuration could not be written')
        .expect(part('start'))
        .toHaveText('Turn on sharing')
    }),
  )

  // M36: the palette's "Share this thread" (`page.pluginmanager.share`) opens this Share's sheet, for its thread only, the
  // same first-Share flow as a press: nothing is written until Turn on sharing.
  it.effect('"Share this thread" from the palette opens the sheet for its own thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareEntryComponent, {})
      s.resolve(CheckSharing, ShareEntryMessage.Solo({ status: solo, threadId: 't1' }))
      s.fireCustomEvent('notre:share-thread', { detail: { threadId: 't2' } })
      s.expectIgnored()
      s.fireCustomEvent('notre:share-thread', { detail: { threadId: 't1' } })
      s.expect(part('sheet')).toExist().expect(part('start')).toHaveText('Turn on sharing')
      s.click(part('start')).resolve(StartSharing, ShareEntryMessage.Started()).expect(part('open')).toBeAbsent()
    }),
  )
})
