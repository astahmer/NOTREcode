import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsCreate,
  threadsExport,
  threadsFork,
  threadsImport,
  threadsDelete,
} from '@notrecode/threads/contracts'
import { fsList } from '@notrecode/tools-core/contracts'
import { toolsCoreFsPlugin } from '@notrecode/tools-core/fs'
import { Effect, Exit, FileSystem, Path, Ref } from 'effect'
import { SqlClient } from 'effect/sql'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { artifactsMedia, artifactsPut, artifactsRemove } from '../src/contracts.ts'
import { MediaIndex } from '../src/media.ts'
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
  it.live('finds a pasted picture after ten thousand text messages on the first read', () =>
    Effect.gen(function* () {
      const { counter, rows } = yield* rowCounter
      const kernel = yield* artifactsKernel({ scratch: yield* scratch, providers: [counter] })
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'Long conversation' })).id
      const plain = yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'hello' }] })
      const picture = yield* kernel.invoke(messagesSend, { thread, parts: [], attachments: [{ base64: pngBase64, name: 'late.png' }] })
      const document = yield* kernel.invoke(threadsExport, { threadId: thread })
      const messages = Array.from({ length: 10_000 }, (_, i) => ({ ...plain, seq: i + 1, id: `plain-${i}` }))
      const copy = yield* kernel.invoke(threadsImport, { asNew: true, document: { ...document, messages: [...messages, { ...picture, seq: 10_001 }] } })
      yield* Ref.set(rows, 0)
      const page = yield* kernel.invoke(artifactsMedia, { thread: copy.id, limit: 24 })
      assert.strictEqual(yield* Ref.getAndSet(rows, 0), 50)
      assert.isNotNull(page.next)
      const second = yield* kernel.invoke(artifactsMedia, { thread: copy.id, limit: 24, cursor: page.next ?? '' })
      assert.deepStrictEqual(second.items, [])
      assert.strictEqual(yield* Ref.getAndSet(rows, 0), 50)
      yield* kernel.invoke(artifactsMedia, { thread: copy.id, limit: 24 })
      assert.strictEqual(yield* Ref.get(rows), 0)
      assert.deepStrictEqual(
        page.items.map(item => item.name),
        ['late.png'],
      )
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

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

  it.live('pages through ignored folder pictures and pages and checks folder access on every page', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(path.join(dir.dir, '.tmp', 'run'), { recursive: true })
      for (const name of ['a.png', 'b.html', 'c.log']) yield* fs.writeFileString(path.join(dir.dir, '.tmp', 'run', name), 'test')
      let allowed = true
      const guard = definePlugin({
        id: 'hide-folder',
        version: '1',
        setup: Effect.succeed([
          contribute(fsList).admit({
            name: 'access',
            guard: () => Effect.succeed(allowed ? Verdict.allow : Verdict.deny('folder is private')),
          }),
        ]),
      })
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [toolsCoreFsPlugin({ root: dir.dir }), guard] })
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'Folder' })).id
      yield* fs.rename(path.join(dir.dir, '.tmp'), path.join(dir.dir, 'moved'))
      const none = yield* kernel.invoke(artifactsMedia, { thread, folder: true })
      assert.deepStrictEqual({ paths: none.folderPaths, next: none.next }, { paths: [], next: null }, 'no .tmp is empty, not a failure')
      yield* fs.rename(path.join(dir.dir, 'moved'), path.join(dir.dir, '.tmp'))
      const first = yield* kernel.invoke(artifactsMedia, { thread, folder: true, limit: 1 })
      assert.deepStrictEqual(first.folderPaths, ['.tmp/run/a.png'])
      assert.isNotNull(first.next)
      const input = { thread, folder: true, cursor: first.next ?? '' }
      const second = yield* kernel.invoke(artifactsMedia, input)
      assert.deepStrictEqual(second.folderPaths, ['.tmp/run/b.html'])
      assert.isNull(second.next)
      allowed = false
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(artifactsMedia, input))))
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
  it.live('what was read is kept: a restart reads no old message again, and two views share one reading', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const { counter, rows, turnedAway } = yield* rowCounter
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [counter] })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Long' })
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [], attachments: [{ base64: pngBase64, name: 'first.png' }] })
      const say = (text: string) => kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })
      yield* Effect.forEach(
        Array.from({ length: 119 }, (_, index) => `message ${index}`),
        say,
      )

      const both = yield* Effect.all([kernel.invoke(artifactsMedia, { thread: thread.id }), kernel.invoke(artifactsMedia, { thread: thread.id })], {
        concurrency: 2,
      })
      assert.deepStrictEqual(
        both.map(page => page.items.map(item => item.name)),
        [['first.png'], ['first.png']],
      )
      assert.strictEqual(yield* Ref.getAndSet(rows, 0), 120, 'the two views read each message once between them')

      yield* say('see out/later.png')
      yield* Effect.forEach(['a', 'b', 'c', 'd'], say)
      const again = yield* artifactsKernel({ scratch: dir, providers: [counter] })
      const later = yield* again.invoke(artifactsMedia, { thread: thread.id })
      assert.strictEqual(yield* Ref.getAndSet(rows, 0), 5, 'after a restart, only the five new messages')
      assert.deepStrictEqual(
        later.items.map(item => [item.name, item.turn]),
        [
          ['later.png', 121],
          ['first.png', 1],
        ],
        'the turn count carries on from the messages read before',
      )
      yield* again.invoke(artifactsMedia, { thread: thread.id })
      assert.strictEqual(yield* Ref.get(rows), 0, 'nothing new: no message is read')

      yield* Ref.set(turnedAway, true)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(again.invoke(artifactsMedia, { thread: thread.id }))), 'what was kept is refused with the thread')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a new picture cannot move a cursor into older messages', () =>
    Effect.gen(function* () {
      const kernel = yield* artifactsKernel({ scratch: yield* scratch })
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'Scrolling' })).id
      const send = (index: number) => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: `see out/${index}.png` }] })
      yield* Effect.forEach(
        Array.from({ length: 51 }, (_, index) => index),
        send,
      )
      const first = yield* kernel.invoke(artifactsMedia, { thread, limit: 50 })
      assert.strictEqual(first.items[0]?.name, '50.png')
      assert.strictEqual(first.items.length, 50)
      yield* send(51)
      const newest = yield* kernel.invoke(artifactsMedia, { thread, limit: 1 })
      assert.strictEqual(newest.items[0]?.name, '51.png')
      const rest = yield* kernel.invoke(artifactsMedia, { thread, cursor: first.next ?? '' })
      assert.deepStrictEqual(
        rest.items.map(item => item.name),
        ['0.png'],
      )
      assert.isNull(rest.next)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a burst of new messages keeps the older window and reads the gap only on scroll', () =>
    Effect.gen(function* () {
      const { counter, rows } = yield* rowCounter
      const kernel = yield* artifactsKernel({ scratch: yield* scratch, providers: [counter] })
      const thread = (yield* kernel.invoke(threadsCreate, { title: 'Burst' })).id
      const send = (text: string) => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })
      yield* send('see out/old.png')
      yield* kernel.invoke(artifactsMedia, { thread, limit: 24 })
      yield* Effect.forEach(
        Array.from({ length: 110 }, (_, i) => String(i)),
        send,
      )
      yield* send('see out/new.png')
      yield* Ref.set(rows, 0)
      const latest = yield* kernel.invoke(artifactsMedia, { thread, limit: 24 })
      assert.deepStrictEqual(
        latest.items.map(item => item.name),
        ['new.png'],
      )
      assert.isAtMost(yield* Ref.getAndSet(rows, 0), 100)
      const older = yield* kernel.invoke(artifactsMedia, { thread, cursor: latest.next ?? '' })
      assert.deepStrictEqual(
        older.items.map(item => item.name),
        ['old.png'],
      )
      assert.strictEqual(yield* Ref.get(rows), 61)
      assert.isNull(older.next)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('another finder starts one thread over, a fork reads its own, and deleting a thread deletes what was kept', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const { counter, rows } = yield* rowCounter
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [counter] })
      const threadOf = Effect.fnUntraced(function* (title: string) {
        const { id } = yield* kernel.invoke(threadsCreate, { title })
        yield* kernel.invoke(messagesSend, { thread: id, parts: [{ _tag: 'Text', text: 'see out/one.png' }] })
        yield* kernel.invoke(messagesSend, { thread: id, parts: [{ _tag: 'Text', text: 'see out/two.png' }] })

        return id
      })
      const names = (thread: string) => Effect.map(kernel.invoke(artifactsMedia, { thread }), page => page.items.map(item => item.name))
      const [one, two] = [yield* threadOf('One'), yield* threadOf('Two')]
      yield* names(one)
      yield* names(two)

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const kept = sql<{
          readonly thread: string
        }>`SELECT thread FROM artifact_media_reads r JOIN artifact_media_found f ON f.read_id = r.id ORDER BY f.read_id, f.seq`
        // As an older finder left it: its mark, and a row this one would not find.
        yield* sql`UPDATE artifact_media_reads SET mark = 'older' WHERE thread = ${one}`
        yield* sql`UPDATE artifact_media_found SET found = replace(found, 'one.png', 'wrong.png')`
        yield* Ref.set(rows, 0)
        assert.deepStrictEqual(yield* names(one), ['two.png', 'one.png'])
        assert.strictEqual(yield* Ref.getAndSet(rows, 0), 2)
        assert.deepStrictEqual(yield* names(two), ['two.png', 'wrong.png'], 'the other thread is not read again')
        assert.strictEqual(yield* Ref.getAndSet(rows, 0), 0)

        const fork = yield* kernel.invoke(threadsFork, { threadId: one, atSeq: 1 })
        yield* kernel.invoke(messagesSend, { thread: fork.id, parts: [{ _tag: 'Text', text: 'see out/fork.png' }] })
        assert.deepStrictEqual(
          [yield* names(fork.id), yield* names(one)],
          [
            ['fork.png', 'one.png'],
            ['two.png', 'one.png'],
          ],
        )

        yield* kernel.invoke(threadsArchive, { thread: two })
        assert.deepStrictEqual((yield* kernel.invoke(threadsDelete, { threads: [two], confirm: true })).purged, [two])
        assert.deepStrictEqual(
          (yield* kept).map(row => row.thread),
          [one, one, fork.id, fork.id],
        )
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: dir.database })))
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('every statement of a reading finds its rows by an index', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      yield* artifactsKernel({ scratch: dir })
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const plans = yield* Effect.forEach(
          [
            sql`EXPLAIN QUERY PLAN SELECT id, mark, read_to, windows, turn, used_at FROM artifact_media_reads WHERE thread = 't' AND reader = 'r'`,
            sql`EXPLAIN QUERY PLAN SELECT found FROM artifact_media_found WHERE read_id = 1 AND seq >= 10 AND seq < 80 ORDER BY seq DESC LIMIT 51`,
            sql`EXPLAIN QUERY PLAN DELETE FROM artifact_media_found WHERE read_id IN (SELECT id FROM artifact_media_reads WHERE thread = 't')`,
            sql`EXPLAIN QUERY PLAN SELECT id FROM artifact_media_reads WHERE used_at < 1 ORDER BY used_at LIMIT 200`,
          ],
          Effect.map(steps => steps.map(step => String(step['detail'])).join('; ')),
        )
        for (const plan of plans) {
          assert.include(plan, 'SEARCH')
          assert.notMatch(plan, /SCAN|TEMP B-TREE/u)
        }
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: dir.database })))
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('what the finder finds is pinned to its version: a change here needs a new `finderVersion`', () =>
    Effect.sync(() => {
      const uri = `artifact:sha256:${'a'.repeat(64)}`
      const { found, turn } = MediaIndex.foundIn({
        turn: 3,
        messages: [
          {
            id: 'm',
            thread: 't',
            seq: 9,
            at: 1,
            author: { id: 'alice', kind: 'human', installation: null },
            onBehalfOf: null,
            correlationId: 'c',
            parts: [
              { _tag: 'AttachmentRef', uri, mediaType: 'image/png', name: 'copy.png', named: '/tmp/copy.png' },
              { _tag: 'ToolResult', callId: 'c', output: { files: [{ uri: uri.replace('aa', 'bb'), mediaType: 'text/html' }] }, isError: false },
              { _tag: 'Text', text: '![](/tmp/copy.png) and `out/a.webp`, out/b.png, `shots/*.png`' },
            ],
          },
        ],
      })
      assert.strictEqual(turn, 4)
      assert.deepStrictEqual(
        [MediaIndex.finderVersion, found[0]?.names.map(name => ('uri' in name ? [name.source, name.uri.slice(0, 18)] : name.pattern))],
        [1, [['attachment', 'artifact:sha256:aa'], ['stored', 'artifact:sha256:bb'], ['named', 'out/a.webp'], ['named', 'out/b.png'], 'shots/*.png']],
      )
    }),
  )
})

/** Counts the message rows `messages.list` answers, and refuses every read once `turnedAway` is set. */
const rowCounter = Effect.gen(function* () {
  const rows = yield* Ref.make(0)
  const turnedAway = yield* Ref.make(false)
  const counter = definePlugin({
    id: 'row-counter',
    version: '1',
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'row-counter',
        band: 'innermost',
        wrap: next => input => Effect.tap(next(input), page => Ref.update(rows, count => count + page.messages.length)),
      }),
      contribute(messagesList).admit({
        name: 'turned-away',
        guard: () => Effect.map(Ref.get(turnedAway), away => (away ? Verdict.deny('not yours') : Verdict.allow)),
      }),
    ]),
  })

  return { counter, rows, turnedAway }
})
