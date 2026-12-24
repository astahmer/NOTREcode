// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { threadsMentionSource } from '@notrecode/threads/ui-metadata'
import { IslandParams } from '@notrecode/web-plugin'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { MailCard } from '../src/ui/mail-card.ts'

const Asked = Schema.Struct({ threads: Schema.Array(Schema.String) })

/** Answers the page's mention sources and the titles of any threads, and records the threads each title read names. */
const recording = (asked: Array<ReadonlyArray<string>>) =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: operation =>
      operation.id === 'ui.contributions'
        ? Schema.decodeUnknownEffect(operation.output)([threadsMentionSource]).pipe(Effect.orDie)
        : Effect.die(`no ${operation.id} in this test`),
    invokeById: (operation, input) =>
      Effect.suspend(() => {
        if (operation !== 'threads.titles') return Effect.die(`no ${operation} in this test`)
        const { threads } = Schema.decodeUnknownSync(Asked)(input)
        asked.push(threads)
        return Effect.succeed({
          threads: threads.map(ref => ({
            ref,
            id: `${ref}-full-id`,
            title: `Title of ${ref}`,
            project: null,
            createdBy: { id: 'local', kind: 'human' },
            createdAt: 1,
            updatedAt: 1,
            archivedAt: null,
            forkedFrom: null,
            importedFrom: null,
          })),
        })
      }),
    stream: operation => Stream.die(`no ${operation.id} in this test`),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

describe('the mail cards of a page', () => {
  // 2026-12-24: opening a long coordinator thread, nine mail cards each sent `threads.titles` for one thread within 2 ms.
  it.live('read the titles of their threads once, and each names its own', () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = []
      const client = recording(asked)
      const targets = Array.from({ length: 9 }, (_, index) => `mailed-${index}`)
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* Effect.forEach(
        targets,
        target => {
          const host = element.appendChild(document.createElement('div'))
          const input = JSON.stringify({ to: `thread:${target}`, body: 'Hello.' })
          const card = MailCard.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ input, output: '', isError: 'false' }))]))
          // The shell hands each slot item its own copy of the page's client (`plugin-island.ts`): the copies share one read.
          const own = Connection.derived({ base: client, derived: { ...client } })
          return BrowserHost.mountEffect(card, {}, host, { head: false }).pipe(Effect.provideService(KernelClient, own))
        },
        { discard: true },
      )
      const drawn = () => [...element.querySelectorAll('[data-mail-call-recipient]')].map(recipient => recipient.textContent)
      yield* settled(element, () => drawn().length === targets.length)

      assert.deepStrictEqual(asked, [targets])
      assert.deepStrictEqual(
        drawn(),
        targets.map(target => `Title of ${target}`),
      )
    }).pipe(Effect.scoped),
  )
})
