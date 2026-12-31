// @vitest-environment happy-dom
import type { Command } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { toasts, type ToastInput } from '@notrecode/web-plugin/toast'
import { composerChannels, type ComposerFacts } from '@notrecode/threads/web/composer-facts'
import { composerStashPush, composerStashTake, type StashAttachment, type StashEntry } from '../src/contracts.ts'
import { stashBinder, stashCommand, stashEvent } from '../src/ui-metadata.ts'
import {
  Configure,
  RecallNewest,
  StashBinderMessage,
  StashBinderNoDeps,
  StashNow,
} from '../src/ui/stash.ts'
import { Effect, Schema, Stream } from 'effect'

const attachment: StashAttachment = {
  name: 'shot.png',
  mediaType: 'image/png',
  size: 4,
  dataUrl: 'data:image/png;base64,AAAA',
  imageRef: '@Image1',
}

const entry: StashEntry = {
  id: 7,
  text: 'a stashed thought @Image1',
  attachments: [attachment],
  createdAt: 1_000,
}

const facts = (overrides: Partial<ComposerFacts> = {}): ComposerFacts => ({
  scope: '',
  threadId: 't1',
  sideChat: false,
  opened: 0,
  draft: '',
  draftReplaces: 0,
  taken: null,
  recalling: false,
  busy: false,
  subagentWorking: false,
  answerWait: false,
  inLine: false,
  runId: '',
  pending: [],
  preparing: 0,
  arriving: [],
  busyEnter: 'queue',
  composerHint: '',
  sendsQueued: 0,
  ...overrides,
})

const eventKey = `@effect/ui/html/document:${JSON.stringify(stashEvent)}`

const configured = (panel: string, threadId = 't1') =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(StashBinderNoDeps, {})
    s.expectHas(Configure.make({}))
    s.resolve(Configure, StashBinderMessage.Configured({ threadId, panel }))

    return s
  })

const heard = (s: HtmlScene.Steps<typeof StashBinderNoDeps>, panel: string) =>
  s.subscription(eventKey, StashBinderMessage.Heard({ panel }))

const heardToasts = () => {
  const heard: Array<ToastInput> = []
  const off = toasts.subscribe(input => heard.push(input))
  return { heard, off }
}

describe('the prompt stash composer item', () => {
  it('contributes the composer lead item and the typed stash page command', () => {
    assert.strictEqual(stashBinder._tag, 'SlotItem')
    assert.strictEqual(stashBinder.slot, 'thread.composer.lead')
    assert.strictEqual(stashBinder.source.module, '@notrecode/notret3-stash/ui/stash')
    assert.strictEqual(stashCommand._tag, 'PageCommand')
    assert.strictEqual(stashCommand.id, 'page.notret3stash.stash')
    assert.deepStrictEqual(stashCommand.run, { _tag: 'PageEvent', event: stashEvent, input: { panel: '{panel}' } })
    assert.strictEqual(stashCommand.authority, 'human')
  })

  it.effect('stashes the focused composer draft and attachments, clears the box and never sends', () =>
    Effect.gen(function* () {
      composerChannels.of('p1').publish(facts({ draft: 'a draft @Image1', pending: [attachment] }))
      const { heard: toastsHeard, off } = heardToasts()
      try {
        const s = yield* configured('p1')
        heard(s, 'p1')
          .expectHas(StashNow.make({ text: 'a draft @Image1', attachments: [attachment] }))
          .resolve(StashNow, StashBinderMessage.Stashed({ count: 1 }))
          .expect(Locator.attr('data-part', 'notret3-stash-binder'))
          .toHaveAttribute('data-busy', 'false')
        s.emitted(IslandEvents.RunCommand({ command: 'composer.restore', input: { text: '', files: [] } }))
        assert.lengthOf(s.current.emitted, 0, 'nothing else is emitted, and nothing sends')
        assert.include(toastsHeard[0]?.message ?? '', 'Draft stashed')
      } finally {
        off()
      }
    }),
  )

  it.effect('an empty box takes the newest stashed draft back, and an empty stash says how to fill it', () =>
    Effect.gen(function* () {
      composerChannels.of('p2').publish(facts({ draft: '', pending: [] }))
      const { heard: toastsHeard, off } = heardToasts()
      try {
        const s = yield* configured('p2')
        heard(s, 'p2')
          .expectHas(RecallNewest.make({}))
          .resolve(RecallNewest, StashBinderMessage.Restored({ entry }))
        s.emitted(
          IslandEvents.RunCommand({
            command: 'composer.restore',
            input: { text: entry.text, files: entry.attachments },
          }),
        )
        assert.lengthOf(s.current.emitted, 0)

        composerChannels.of('p3').publish(facts({ draft: '', pending: [] }))
        const empty = yield* configured('p3')
        heard(empty, 'p3')
          .expectHas(RecallNewest.make({}))
          .resolve(RecallNewest, StashBinderMessage.Restored({ entry: null }))
        assert.lengthOf(empty.current.emitted, 0, 'an empty stash restores nothing')
        assert.include(toastsHeard[0]?.message ?? '', 'No stashed draft to restore')
      } finally {
        off()
      }
    }),
  )

  it.effect('ignores another panel’s event and reports failures as a toast', () =>
    Effect.gen(function* () {
      composerChannels.of('p4').publish(facts({ draft: 'on p4' }))
      const { heard: toastsHeard, off } = heardToasts()
      try {
        const s = yield* configured('p4')
        heard(s, 'p9')
        assert.lengthOf(s.current.pending, 0, 'another panel’s event issues no command')

        composerChannels.of('p5').publish(facts({ draft: 'too big' }))
        const failing = yield* configured('p5')
        heard(failing, 'p5').resolve(StashNow, StashBinderMessage.Failed({ message: 'the draft is too large — shorten it' }))
        assert.strictEqual(failing.current.emitted.length, 0)
        assert.strictEqual(toastsHeard[0]?.message, 'the draft is too large — shorten it')
      } finally {
        off()
      }
    }),
  )

  it.effect('the commands call the stash operations with the composer’s draft and report failures as a toast', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, input) => {
          calls.push({ operation: operation.id, input })
          if (operation.id === composerStashPush.id)
            return Schema.decodeUnknownEffect(operation.output)({ entry, count: 1 }).pipe(Effect.orDie)
          if (operation.id === composerStashTake.id)
            return Schema.decodeUnknownEffect(operation.output)({ entry, count: 0 }).pipe(Effect.orDie)
          return Effect.die(new Error(`unexpected operation ${operation.id}`))
        },
        invokeById: () => Effect.die('no invokeById in this test'),
        stream: () => Stream.empty,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      // SAFETY: the command type allows reads of the page's framework; these commands make none.
      const alone = <A>(answer: Effect.Effect<A, never, Command.FrameworkService>) => answer as Effect.Effect<A>
      const push = yield* StashNow.pipe(Effect.provide(StashNow.layer), Effect.provideService(KernelClient, client))
      const pushed = yield* alone(push({ text: 'from the client', attachments: [attachment] }))
      assert.deepStrictEqual(pushed, StashBinderMessage.Stashed({ count: 1 }))
      assert.deepStrictEqual(calls[0], {
        operation: composerStashPush.id,
        input: { text: 'from the client', attachments: [attachment] },
      })
      const recall = yield* RecallNewest.pipe(Effect.provide(RecallNewest.layer), Effect.provideService(KernelClient, client))
      const taken = yield* alone(recall({}))
      assert.deepStrictEqual(taken, StashBinderMessage.Restored({ entry }))
      assert.strictEqual(calls[1]?.operation, composerStashTake.id)
    }),
  )
})
