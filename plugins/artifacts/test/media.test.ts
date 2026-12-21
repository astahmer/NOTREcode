import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { toolsCoreFsPlugin } from '@notrecode/tools-core/fs'
import { Effect, Exit, FileSystem, Path, Ref } from 'effect'
import { artifactsMedia, artifactsPut, artifactsRemove } from '../src/contracts.ts'
import { alice, artifactsKernel, pngBase64, scratch } from './harness.ts'

const bot = agent('bot')

/** A 2×1 PNG: a second picture whose bytes differ from the 1×1 one, so the pair is two artifacts. */
const widePng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwH4QBEfcD/ePF9e8AAAAASUVORK5CYII='

/**
 * `artifacts.media`: the pictures, cards and files of a thread, or of every thread, the way a person looks for them
 * later (Google Photos' timeline, Telegram's shared media): who sent each, in which turn, when, newest first. It reads
 * messages through `messages.list`, so a guard that hides a thread from the caller hides its media too.
 */
describe('artifacts.media', () => {
  it.live('indexes attachments, stored cards and named images per message, with sender, turn, time and pairs', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix the header' })
      const first = yield* kernel.invoke(messagesSend, {
        thread: thread.id,
        parts: [{ _tag: 'Text', text: 'before and after' }],
        attachments: [
          { base64: `data:image/png;base64,${pngBase64}`, name: 'Screenshot 2026-12-06 at 10.00.png' },
          { base64: `data:image/png;base64,${widePng}`, name: 'header.png' },
        ],
      })
      const card = yield* kernel.invoke(artifactsPut, { text: '<h1>Plan</h1>', mediaType: 'text/html', name: 'plan.html', thread: thread.id })
      const reply = yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [
            { _tag: 'ToolCall', callId: 'c1', tool: 'artifacts.put', input: { text: '<h1>Plan</h1>' } },
            { _tag: 'ToolResult', callId: 'c1', output: card, isError: false },
            { _tag: 'Text', text: 'Here is the result: ![after](docs/shots/after-desktop.png) and `https://example.com/a.webp`.' },
          ],
        })
        .pipe(withInvocation(bot))
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'thanks' }], attachments: [{ text: 'log', name: 'trace.log' }] })

      const all = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.strictEqual(all.threads, 1)
      assert.deepStrictEqual(
        all.items.map(item => [item.name, item.kind, item.source, item.turn, item.sender.kind, item.pair]),
        [
          ['trace.log', 'file', 'attachment', 2, 'human', null],
          ['plan.html', 'card', 'stored', 1, 'agent', null],
          ['after-desktop.png', 'screenshot', 'named', 1, 'agent', 'after'],
          ['a.webp', 'image', 'named', 1, 'agent', 'before'],
          ['Screenshot 2026-12-06 at 10.00.png', 'screenshot', 'attachment', 1, 'human', 'before'],
          ['header.png', 'image', 'attachment', 1, 'human', 'after'],
        ],
        'newest message first; inside one message, the order it carries them',
      )
      const [shot, header] = all.items.slice(-2)
      assert.strictEqual(shot?.messageId, first.id)
      assert.strictEqual(shot?.threadTitle, 'Fix the header')
      assert.deepStrictEqual([shot?.width, shot?.height, header?.width, header?.height], [1, 1, 2, 1], 'the pixel size comes from the image header')
      assert.match(shot?.src ?? '', /^\/artifacts\/sha256%3A[0-9a-f]{64}\?token=/u, 'a stored file carries a read handle path')
      const again = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.deepStrictEqual(
        again.items.map(item => item.src),
        all.items.map(item => item.src),
        'a read soon after draws the same handle, so a refreshed picture keeps its src',
      )
      const named = all.items.find(item => item.name === 'after-desktop.png')
      assert.deepStrictEqual([named?.uri, named?.src, named?.messageId], ['docs/shots/after-desktop.png', null, reply.id], 'a workspace path has no handle')
      assert.strictEqual(all.items.find(item => item.name === 'a.webp')?.src, 'https://example.com/a.webp')

      const agentShots = yield* kernel.invoke(artifactsMedia, { thread: thread.id, sender: 'agent', kinds: ['screenshot', 'card'] })
      assert.deepStrictEqual(
        agentShots.items.map(item => item.name),
        ['plan.html', 'after-desktop.png'],
      )

      const paged = yield* kernel.invoke(artifactsMedia, { thread: thread.id, limit: 4 })
      assert.strictEqual(paged.items.length, 4)
      assert.isNotNull(paged.next)
      const rest = yield* kernel.invoke(artifactsMedia, { thread: thread.id, limit: 4, cursor: paged.next ?? '' })
      assert.deepStrictEqual(
        [...paged.items, ...rest.items].map(item => item.id),
        all.items.map(item => item.id),
        'two pages are the whole list, in order, once each',
      )
      assert.isNull(rest.next)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a stored file whose entry was removed or whose bytes are gone is not listed, so no tile draws a broken picture', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* artifactsKernel({ scratch: dir })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Cleaned up' })
      yield* kernel.invoke(messagesSend, {
        thread: thread.id,
        parts: [],
        attachments: [
          { base64: `data:image/png;base64,${pngBase64}`, name: 'kept.png' },
          { base64: `data:image/png;base64,${widePng}`, name: 'reaped.png' },
          { text: 'the log', name: 'wiped.log' },
        ],
      })
      const listed = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      const idOf = (name: string) => (listed.items.find(item => item.name === name)?.uri ?? '').replace(/^artifact:/u, '')
      yield* kernel.invoke(artifactsRemove, { id: idOf('reaped.png'), confirm: true })
      const hex = idOf('wiped.log').replace(/^sha256:/u, '')
      yield* fs.remove(dir.join('artifacts', 'sha256', hex.slice(0, 2), hex))

      const media = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.deepStrictEqual(
        media.items.map(item => item.name),
        ['kept.png'],
        'an entry a cleanup removed and a file deleted from the store both leave the list',
      )
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('expands the image patterns a message names against the workspace, and drops one that matches nothing (r84)', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(path.join(dir.dir, 'shots'), { recursive: true })
      yield* fs.writeFileString(path.join(dir.dir, 'shots', '01-appearance-desktop.png'), 'a')
      yield* fs.writeFileString(path.join(dir.dir, 'shots', '02-hover-prev.png'), 'b')
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [toolsCoreFsPlugin({ root: dir.dir })] })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Shots' })
      yield* kernel.invoke(messagesSend, {
        thread: thread.id,
        parts: [{ _tag: 'Text', text: 'Took `shots/{01-appearance-desktop,02-hover-prev}.png` and `shots/*.webp`, missing `shots/gone.png`.' }],
      })
      const media = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.deepStrictEqual(
        media.items.map(item => item.name),
        ['gone.png', '01-appearance-desktop.png', '02-hover-prev.png'],
        'the brace expands to the files it names; the pattern that matches nothing is dropped; a plain missing file stays',
      )
      assert.isFalse(
        media.items.some(item => /[{*]/u.test(item.name)),
        'no card is titled with the pattern itself',
      )
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('every thread the caller may read, and none a guard on messages.list hides from it', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const hidden: Array<string> = []
      const guard = definePlugin({
        id: 'hide-thread',
        version: '1',
        setup: Effect.succeed([
          contribute(messagesList).admit({
            name: 'hide',
            guard: input => Effect.succeed(hidden.includes(input.thread) ? Verdict.deny('not yours') : Verdict.allow),
          }),
        ]),
      })
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [guard] })
      const one = yield* kernel.invoke(threadsCreate, { title: 'One' })
      const two = yield* kernel.invoke(threadsCreate, { title: 'Two' })
      yield* kernel.invoke(messagesSend, { thread: one.id, parts: [], attachments: [{ base64: pngBase64, name: 'one.png' }] })
      yield* kernel.invoke(messagesSend, { thread: two.id, parts: [{ _tag: 'Text', text: 'see out/two.png' }] })

      const both = yield* kernel.invoke(artifactsMedia, {})
      assert.strictEqual(both.threads, 2)
      // Which thread reads as newer is a clock tie when both sends land in the same millisecond (a fast host does): this
      // test proves visibility, so it compares the set; newest-first order has its own test with distinct times.
      assert.deepStrictEqual(
        both.items.map(item => [item.threadTitle, item.name]).toSorted(([left], [right]) => String(left).localeCompare(String(right))),
        [
          ['One', 'one.png'],
          ['Two', 'two.png'],
        ],
      )

      hidden.push(two.id)
      const visible = yield* kernel.invoke(artifactsMedia, {})
      assert.deepStrictEqual(
        visible.items.map(item => item.name),
        ['one.png'],
        'a thread the caller may not read lends none of its media',
      )
      const refused = yield* Effect.exit(kernel.invoke(artifactsMedia, { thread: two.id }))
      assert.isTrue(Exit.isFailure(refused), 'asking for that thread by id is refused as messages.list refuses it')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  it.live('a read after the first fetches only the messages that landed since (the panel refreshes every few seconds)', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const rows = yield* Ref.make(0)
      const counter = definePlugin({
        id: 'row-counter',
        version: '1',
        setup: Effect.succeed([
          contribute(messagesList).around({
            name: 'row-counter',
            band: 'innermost',
            wrap: next => input => Effect.tap(next(input), page => Ref.update(rows, count => count + page.messages.length)),
          }),
        ]),
      })
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [counter] })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Long' })
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [], attachments: [{ base64: pngBase64, name: 'first.png' }] })
      yield* Effect.forEach(
        Array.from({ length: 40 }, (_, index) => `message ${index}`),
        text => kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }),
      )

      assert.deepStrictEqual(
        (yield* kernel.invoke(artifactsMedia, { thread: thread.id })).items.map(item => item.name),
        ['first.png'],
      )
      assert.isAtLeast(yield* Ref.getAndSet(rows, 0), 41, 'the first read walks the thread')
      yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.isAtMost(yield* Ref.getAndSet(rows, 0), 1, 'nothing new: only the newest known row is read back')

      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'see out/later.png' }] })
      const later = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.isAtMost(yield* Ref.getAndSet(rows, 0), 2, 'one new message: the newest known row and the new one')
      assert.deepStrictEqual(
        later.items.map(item => [item.name, item.turn]),
        [
          ['later.png', 42],
          ['first.png', 1],
        ],
        'the turn count carries on from the messages read before',
      )
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
