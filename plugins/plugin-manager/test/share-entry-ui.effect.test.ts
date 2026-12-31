// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import type { SharingStatus } from '../src/contracts.ts'
import shareEntry, { CheckSharing, ShareEntryMessage, shareEntryComponent, StartSharing } from '../src/ui/share-entry.ts'

/**
 * Share on a solo home (multiplayer M34): the thread header's Share while the people plugins are off. A press says what
 * sharing enables before anything changes; Enable sharing is the only write, Cancel none.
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

  it.effect('a press lists what sharing enables; Cancel writes nothing, Enable sharing starts it and steps aside', () =>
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
        .toHaveText('Enable sharing')
    }),
  )

  // M36: the palette's "Share this thread" (`page.pluginmanager.share`) opens this Share's sheet, for its thread only, the
  // same first-Share flow as a press: nothing is written until Enable sharing.
  it.effect('"Share this thread" from the palette opens the sheet for its own thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareEntryComponent, {})
      s.resolve(CheckSharing, ShareEntryMessage.Solo({ status: solo, threadId: 't1' }))
      s.fireCustomEvent('notre:share-thread', { detail: { threadId: 't2' } })
      s.expectIgnored()
      s.fireCustomEvent('notre:share-thread', { detail: { threadId: 't1' } })
      s.expect(part('sheet')).toExist().expect(part('start')).toHaveText('Enable sharing')
      s.resolve(CheckSharing, ShareEntryMessage.Solo({ status: solo, threadId: 't1' }))
      s.click(part('start')).resolve(StartSharing, ShareEntryMessage.Started()).expect(part('open')).toBeAbsent()
    }),
  )

  it.effect('opens once it draws when Share was asked for before the read answered', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(shareEntryComponent, {})
      s.expect(part('sheet')).toBeAbsent()
      s.resolve(CheckSharing, ShareEntryMessage.Solo({ status: solo, threadId: 't1', asked: true }))
      s.expect(part('sheet')).toExist()
    }),
  )

  // The header is drawn anew with every thread: five threads opened in a row asked the server the same thing five times.
  it.effect('takes the answer another thread had within the last minute', () =>
    Effect.gen(function* () {
      const accepted: Array<number | undefined> = []
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, _input, request) =>
          Effect.suspend(() => {
            accepted.push(request?.maxAge)
            return Schema.decodeUnknownEffect(operation.output)(solo).pipe(Effect.orDie)
          }),
        invokeById: () => Effect.never,
        stream: () => Stream.never,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(0),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const entry = shareEntry.component.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ threadId: 't1' }))]))
      const play = yield* HtmlPlay.make(entry, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, client))
      yield* play.expect(part('open')).toHaveText('Share')
      assert.deepStrictEqual(accepted, [60_000])
    }).pipe(Effect.scoped),
  )
})
