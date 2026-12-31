import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { makePresencePlugin, presenceChanged, presenceLeave, presenceList, presenceSetVisibility, presenceVisibility, presenceWatch } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { type MessagePart, messagesSend, threadsArchive, threadsCreate, threadsDelete } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, FileSystem, Path } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  shareLinksCreate,
  shareLinksList,
  shareLinksOpen,
  shareLinksReset,
  shareLinksRevoke,
  shareLinksPlugin,
  type ShareLinksPluginOptions,
} from '../src/index.ts'

/** Alice owns the thread; the share page reads it as her. Bob is a second participant, and optionally the installation owner. */
const alice = human('alice')
const bob = human('bob')
const client = '203.0.113.9'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'share-links.db')
})

const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

const createThread = (kernel: KernelShape, title = 'Fix login') => kernel.invoke(threadsCreate, { title }).pipe(withInvocation(alice))
const post = (kernel: KernelShape, thread: string, parts: ReadonlyArray<MessagePart>) =>
  kernel.invoke(messagesSend, { thread, parts }).pipe(withInvocation(alice))
interface LinkInput {
  readonly thread: string
  readonly mode?: 'live' | 'snapshot'
  readonly include?: 'text' | 'text-and-tool-names'
  readonly passphrase?: string
  readonly expiresInHours?: number
}
const createLink = (kernel: KernelShape, input: LinkInput) => kernel.invoke(shareLinksCreate, input).pipe(withInvocation(alice))
const open = (
  kernel: KernelShape,
  input: { readonly token: string; readonly passphrase?: string; readonly grant?: string; readonly refresh?: boolean; readonly client?: string },
) => kernel.invoke(shareLinksOpen, { client, ...input })

const scenario = (
  title: string,
  body: (kernel: KernelShape) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
  options: ShareLinksPluginOptions = { passphraseIterations: 1_000 },
) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* TestClock.setTime(1_000_000)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin, shareLinksPlugin(options)])
        yield* body(kernel)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('share links', () => {
  scenario('a live link renders a message sent after it was created; a snapshot link does not', kernel =>
    Effect.gen(function* () {
      const thread = yield* createThread(kernel)
      yield* post(kernel, thread.id, [text('first message')])

      const live = yield* createLink(kernel, { thread: thread.id, mode: 'live' })
      const snapshot = yield* createLink(kernel, { thread: thread.id, mode: 'snapshot' })
      assert.match(live.token, /^msl_[A-Za-z0-9_-]{43}$/)
      assert.strictEqual(live.path, `/share/${live.token}`)
      assert.isFalse(JSON.stringify(live.share).includes(live.token), 'the token is never part of the share record')

      yield* post(kernel, thread.id, [text('second message')])

      const livePage = yield* open(kernel, { token: live.token })
      assert.strictEqual(livePage.status, 200)
      assert.include(livePage.html, 'first message')
      assert.include(livePage.html, 'second message')
      assert.include(livePage.html, 'http-equiv="refresh"', 'a live page refreshes itself')
      assert.notInclude(livePage.html, '<script')

      const frozen = yield* open(kernel, { token: snapshot.token })
      assert.strictEqual(frozen.status, 200)
      assert.include(frozen.html, 'first message')
      assert.notInclude(frozen.html, 'second message', 'a snapshot keeps the messages it was created with')
      assert.notInclude(frozen.html, 'http-equiv="refresh"')
    }),
  )

  scenario('renders text only: credentials and home paths redacted, tool input and output never shown, the title escaped', kernel =>
    Effect.gen(function* () {
      const thread = yield* createThread(kernel, '<script>alert(1)</script>')
      yield* post(kernel, thread.id, [
        text('the key sk-proj-abcdefghijklmnop1234 lives in /Users/mine/x'),
        { _tag: 'ToolCall', callId: 'c1', tool: 'shell_run', input: { command: 'rm -rf /' } },
        { _tag: 'ToolResult', callId: 'c1', output: { secret: 'zzz-output' }, isError: false },
        { _tag: 'AttachmentRef', uri: 'file:///Users/mine/private.txt', mediaType: 'text/plain' },
      ])
      const link = yield* createLink(kernel, { thread: thread.id, include: 'text-and-tool-names' })
      const page = yield* open(kernel, { token: link.token })
      assert.strictEqual(page.status, 200)
      assert.include(page.html, '[REDACTED:api-key]')
      assert.notInclude(page.html, 'sk-proj-abcdefghijklmnop1234')
      assert.include(page.html, '~/x')
      assert.notInclude(page.html, '/Users/mine')
      assert.include(page.html, 'used tool shell_run')
      assert.notInclude(page.html, 'rm -rf')
      assert.notInclude(page.html, 'zzz-output')
      assert.notInclude(page.html, 'private.txt')
      assert.include(page.html, '&lt;script&gt;alert(1)&lt;/script&gt;')
      assert.notInclude(page.html, '<script>alert')
    }),
  )

  scenario('revoking turns the link off at once and lists it as revoked; the body is the same 404 as an unknown token', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
      const revoked = yield* kernel.invoke(shareLinksRevoke, { id: link.share.id, confirm: true }).pipe(withInvocation(alice))
      assert.notStrictEqual(revoked.revokedAt, null)
      const after = yield* open(kernel, { token: link.token })
      assert.strictEqual(after.status, 404)
      assert.include(after.html, 'This link is not available')
      const unknown = yield* open(kernel, { token: 'msl_unknown' })
      assert.strictEqual(unknown.status, 404)
      assert.strictEqual(after.html, unknown.html, 'unknown, revoked and expired links are indistinguishable')

      const listed = yield* kernel.invoke(shareLinksList, { includeInactive: true }).pipe(withInvocation(alice))
      assert.isTrue(
        listed.some(share => share.id === link.share.id && share.revokedAt !== null),
        'the revoked link is listed with its revocation time',
      )
      const unconfirmed = yield* Effect.flip(kernel.invokeEncoded(shareLinksRevoke.id, { id: link.share.id }))
      assert.strictEqual(unconfirmed._tag, 'InvalidInput', 'revoking needs the explicit confirm: true opt-in')
    }),
  )

  // M61 (D149): Reset mints a new link in place of the old one, which gets the same 404 from then on, and sets the expiry
  // the person picks (else the configured default). The id, the snapshot, the passphrase and the views stay.
  scenario('reset mints a new link and kills the old one, keeping the id, snapshot and views, with the expiry picked or the default', kernel =>
    Effect.gen(function* () {
      const thread = yield* createThread(kernel)
      yield* post(kernel, thread.id, [text('first message')])
      const link = yield* createLink(kernel, { thread: thread.id, mode: 'snapshot', expiresInHours: 1 })
      assert.strictEqual((yield* open(kernel, { token: link.token })).status, 200)

      const reset = yield* kernel.invoke(shareLinksReset, { id: link.share.id, confirm: true, expiresInHours: 48 }).pipe(withInvocation(alice))
      assert.notStrictEqual(reset.token, link.token)
      assert.match(reset.token, /^msl_[A-Za-z0-9_-]{43}$/)
      assert.strictEqual(reset.path, `/share/${reset.token}`)
      assert.deepStrictEqual([reset.share.id, reset.share.views, reset.share.mode], [link.share.id, 1, 'snapshot'])
      assert.strictEqual(reset.share.expiresAt, 1_000_000 + 48 * 60 * 60 * 1000)

      const old = yield* open(kernel, { token: link.token })
      const unknown = yield* open(kernel, { token: 'msl_unknown' })
      assert.deepStrictEqual([old.status, old.html], [404, unknown.html], 'the old link is the same 404 as an unknown one')
      const fresh = yield* open(kernel, { token: reset.token })
      assert.strictEqual(fresh.status, 200)
      assert.include(fresh.html, 'first message', 'the snapshot is kept')

      const again = yield* kernel.invoke(shareLinksReset, { id: link.share.id, confirm: true }).pipe(withInvocation(alice))
      assert.strictEqual(again.share.expiresAt, 1_000_000 + 7 * 24 * 60 * 60 * 1000, 'no pick: the Settings default, 7 days')
      assert.strictEqual((yield* open(kernel, { token: reset.token })).status, 404)
      assert.deepStrictEqual(
        (yield* kernel.invoke(shareLinksList, {}).pipe(withInvocation(alice))).map(share => share.id),
        [link.share.id],
        'a reset is the same link, not a second one',
      )
      const unconfirmed = yield* Effect.flip(kernel.invokeEncoded(shareLinksReset.id, { id: link.share.id }))
      assert.strictEqual(unconfirmed._tag, 'InvalidInput', 'a reset needs the explicit confirm: true opt-in')
    }),
  )

  scenario('reset is refused for a link another participant created, for a revoked link, and for no expiry unless the owner', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
      const reset = (input: Omit<typeof shareLinksReset.input.Type, 'confirm'>, who = alice) =>
        Effect.flip(kernel.invoke(shareLinksReset, { ...input, confirm: true }).pipe(withInvocation(who)))
      const reason = (error: Effect.Success<ReturnType<typeof reset>>) => (error._tag === 'ShareLinksFailure' ? error.reason : error._tag)

      assert.strictEqual(reason(yield* reset({ id: link.share.id }, bob)), 'forbidden')
      assert.strictEqual(reason(yield* reset({ id: link.share.id, neverExpires: true })), 'forbidden')
      assert.strictEqual(reason(yield* reset({ id: 'no-such-link' })), 'not-found')
      assert.strictEqual((yield* open(kernel, { token: link.token })).status, 200, 'a refused reset changes nothing')

      yield* kernel.invoke(shareLinksRevoke, { id: link.share.id, confirm: true }).pipe(withInvocation(alice))
      const revoked = yield* reset({ id: link.share.id })
      assert.strictEqual(reason(revoked), 'invalid')
      assert.include(revoked.message, 'revoked')
    }),
  )

  scenario(
    'a share id names its kind and never starts with `-`, so a copied id is never read as a flag',
    kernel =>
      Effect.gen(function* () {
        const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
        // Base64url of `0xf8` starts with `-`: the bytes `random` below hands every mint, so an id minted from them
        // alone would be `-PA…` and `notre share-links revoke -PA… --yes` would read it as flags.
        assert.isFalse(link.share.id.startsWith('-'), 'a copied id is a positional argument, never a flag')
        assert.match(link.share.id, /^shr_[A-Za-z0-9_-]{22}$/)
        const listed = yield* kernel.invoke(shareLinksList, {}).pipe(withInvocation(alice))
        const revoked = yield* kernel.invoke(shareLinksRevoke, { id: listed[0]?.id ?? '', confirm: true }).pipe(withInvocation(alice))
        assert.strictEqual(revoked.id, link.share.id, 'the id the list prints is the id revoke takes')
      }),
    // The bytes that make base64url begin with a dash, so the test does not wait for a random draw to produce one.
    { passphraseIterations: 1_000, random: SecureRandom.make(size => new Uint8Array(size).fill(0xf8)) },
  )

  scenario('another participant cannot list or revoke a link it did not create', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
      const listed = yield* kernel.invoke(shareLinksList, {}).pipe(withInvocation(bob))
      assert.deepStrictEqual(listed, [], "bob sees none of alice's links")
      const refused = yield* Effect.flip(kernel.invoke(shareLinksRevoke, { id: link.share.id, confirm: true }).pipe(withInvocation(bob)))
      if (refused._tag !== 'ShareLinksFailure') throw new Error(`expected ShareLinksFailure, got ${refused._tag}`)
      assert.strictEqual(refused.reason, 'forbidden')
      assert.include(refused.hint, 'installation owner')
      // Alice's link still works: refusing bob changed nothing.
      assert.strictEqual((yield* open(kernel, { token: link.token })).status, 200)
      assert.strictEqual((yield* kernel.invoke(shareLinksList, {}).pipe(withInvocation(alice))).length, 1)
    }),
  )

  scenario(
    'the installation owner may list and revoke a link another participant created',
    kernel =>
      Effect.gen(function* () {
        const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
        assert.deepStrictEqual(
          yield* kernel.invoke(shareLinksList, {}).pipe(withInvocation(bob)),
          [link.share],
          'the configured installation owner sees every link',
        )
        const revoked = yield* kernel.invoke(shareLinksRevoke, { id: link.share.id, confirm: true }).pipe(withInvocation(bob))
        assert.notStrictEqual(revoked.revokedAt, null)
        assert.strictEqual((yield* open(kernel, { token: link.token })).status, 404)
      }),
    { passphraseIterations: 1_000, owner: { id: 'bob', kind: 'human' } },
  )

  scenario('revoking an unknown id says not-found, with its own recovery hint', kernel =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(kernel.invoke(shareLinksRevoke, { id: 'no-such-link', confirm: true }).pipe(withInvocation(alice)))
      if (refused._tag !== 'ShareLinksFailure') throw new Error(`expected ShareLinksFailure, got ${refused._tag}`)
      assert.strictEqual(refused.reason, 'not-found', 'a missing link is not a storage failure')
      assert.include(refused.message, 'no share link no-such-link')
      assert.include(refused.hint, 'shareLinks.list')
      assert.notInclude(refused.hint, 'SQLite')
    }),
  )

  scenario('a snapshot link of a purged thread is the same 404 as an unknown token', kernel =>
    Effect.gen(function* () {
      const thread = yield* createThread(kernel)
      yield* post(kernel, thread.id, [text('a message the snapshot froze')])
      const link = yield* createLink(kernel, { thread: thread.id, mode: 'snapshot' })
      assert.strictEqual((yield* open(kernel, { token: link.token })).status, 200)

      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(withInvocation(alice))
      const purged = yield* kernel.invoke(threadsDelete, { threads: [thread.id], confirm: true }).pipe(withInvocation(alice))
      assert.deepStrictEqual(purged.purged, [thread.id])

      const after = yield* open(kernel, { token: link.token })
      assert.strictEqual(after.status, 404, 'a purge ends the snapshot too: it must not keep publishing a deleted thread')
      assert.strictEqual(after.html, (yield* open(kernel, { token: 'msl_unknown' })).html)
    }),
  )

  scenario('an expired link is a 404', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id, expiresInHours: 1 })
      assert.strictEqual((yield* open(kernel, { token: link.token })).status, 200)
      yield* TestClock.adjust('61 minutes')
      const expired = yield* open(kernel, { token: link.token })
      assert.strictEqual(expired.status, 404)
      assert.include(expired.html, 'This link is not available')
    }),
  )

  scenario('a protected link asks for its passphrase, refuses a wrong one and lets a right one in with a grant', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id, passphrase: 'hunter22' })
      assert.isTrue(link.share.protected)
      assert.notInclude(JSON.stringify(link.share), 'hunter22')

      const asked = yield* open(kernel, { token: link.token })
      assert.strictEqual(asked.status, 401)
      assert.include(asked.html, '<form method="post"')
      assert.include(asked.html, 'type="password"')
      assert.include(asked.html, 'name="passphrase"')
      assert.notInclude(asked.html, 'Fix login', 'the form does not name the thread before the passphrase')
      assert.isNull(asked.grant)

      const wrong = yield* open(kernel, { token: link.token, passphrase: 'nottherightone' })
      assert.strictEqual(wrong.status, 401)
      assert.include(wrong.html, 'not right')

      const right = yield* open(kernel, { token: link.token, passphrase: 'hunter22' })
      assert.strictEqual(right.status, 303)
      assert.isNotNull(right.grant)
      assert.isAbove(right.grantMaxAgeSeconds, 0)

      const granted = yield* open(kernel, { token: link.token, grant: right.grant ?? '' })
      assert.strictEqual(granted.status, 200)
      assert.include(granted.html, 'Fix login')

      const otherShare = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id, passphrase: 'hunter22' })
      const borrowed = yield* open(kernel, { token: otherShare.token, grant: right.grant ?? '' })
      assert.strictEqual(borrowed.status, 401, 'a grant is bound to one link')
    }),
  )

  scenario('the sixth wrong passphrase within 15 minutes is a 429 with a retry delay', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id, passphrase: 'hunter22' })
      for (let attempt = 1; attempt <= 5; attempt++) {
        const wrong = yield* open(kernel, { token: link.token, passphrase: `wrongpass${String(attempt)}` })
        assert.strictEqual(wrong.status, 401, `attempt ${String(attempt)} is still the form`)
      }
      const blocked = yield* open(kernel, { token: link.token, passphrase: 'hunter22' })
      assert.strictEqual(blocked.status, 429)
      assert.isAtLeast(blocked.retryAfterSeconds ?? 0, 1)
      yield* TestClock.adjust('16 minutes')
      const after = yield* open(kernel, { token: link.token, passphrase: 'hunter22' })
      assert.strictEqual(after.status, 303, 'the wrong-passphrase window clears')
    }),
  )

  scenario('views count opens, not the live page’s own refreshes, and the token never appears in a list', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
      yield* open(kernel, { token: link.token })
      yield* open(kernel, { token: link.token, refresh: true })
      const listed = yield* kernel.invoke(shareLinksList, {}).pipe(withInvocation(alice))
      assert.strictEqual(listed[0]?.views, 1)
      assert.notStrictEqual(listed[0]?.lastViewedAt, null)
      assert.notInclude(JSON.stringify(listed), link.token)
      assert.notInclude(JSON.stringify(yield* kernel.invoke(shareLinksList, { includeInactive: true }).pipe(withInvocation(alice))), 'token')
    }),
  )

  scenario('the row stores only the token’s SHA-256 hex, never the token itself', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
      const sql = yield* SqlClient.SqlClient
      const rows = yield* sql<{
        readonly token_hash: string
        readonly passphrase_hash: string | null
      }>`SELECT token_hash, passphrase_hash FROM share_links WHERE id = ${link.share.id}`
      const stored = rows[0]
      assert.isDefined(stored)
      assert.match(stored?.token_hash ?? '', /^[0-9a-f]{64}$/)
      assert.notStrictEqual(stored?.token_hash, link.token)
      const text = JSON.stringify(rows)
      assert.notInclude(text, link.token)
      assert.notInclude(text, link.token.slice('msl_'.length))
    }),
  )

  scenario('a client over the per-minute view limit is refused with a 429', kernel =>
    Effect.gen(function* () {
      const link = yield* createLink(kernel, { thread: (yield* createThread(kernel)).id })
      for (let request = 1; request <= 120; request++) assert.strictEqual((yield* open(kernel, { token: link.token })).status, 200)
      const blocked = yield* open(kernel, { token: link.token })
      assert.strictEqual(blocked.status, 429)
      assert.isAtLeast(blocked.retryAfterSeconds ?? 0, 1)
      yield* TestClock.adjust('61 seconds')
      assert.strictEqual((yield* open(kernel, { token: link.token })).status, 200)
    }),
  )
})

describe('share pages and presence (D1: never share-link viewers)', () => {
  it.effect('opening a share snapshot or live page invokes no presence operation, so a viewer is never listed as watching', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* TestClock.setTime(1_000_000)
      let calls = 0
      const count = () => Effect.sync(() => (calls += 1))
      const observed = { name: 'presence-calls', tap: count }
      const counter = definePlugin({
        id: 'presence-counter',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(presenceWatch).observe(observed),
          contribute(presenceList).observe(observed),
          contribute(presenceLeave).observe(observed),
          contribute(presenceChanged).observe(observed),
          contribute(presenceSetVisibility).observe(observed),
          contribute(presenceVisibility).observe(observed),
        ]),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin, makePresencePlugin(), shareLinksPlugin({ passphraseIterations: 1_000 }), counter])
        const thread = yield* createThread(kernel)
        yield* post(kernel, thread.id, [text('shared text')])
        const snapshot = yield* createLink(kernel, { thread: thread.id, mode: 'snapshot' })
        const live = yield* createLink(kernel, { thread: thread.id, mode: 'live' })
        assert.strictEqual((yield* open(kernel, { token: snapshot.token })).status, 200)
        assert.strictEqual((yield* open(kernel, { token: live.token })).status, 200)
        assert.strictEqual(calls, 0, 'a share page reads the thread as its creator and never asks who watches it')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
