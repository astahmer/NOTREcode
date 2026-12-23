import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { notre, remoteParity } from './parity.ts'
import { consumed, InboxItems, notify, seed, tokenEnv, transcript } from './remote-b8a.fixtures.ts'

describe('B8a prints the same text locally and over --remote-url', () => {
  it.live(
    'local and --remote-url output match for trust, review comment, inbox, mcp, memory, sessions and wake',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seeded = yield* seed(dirs)
        const parity = yield* remoteParity(dirs, {
          expose: ['@default', '@admin', 'capabilities.list', 'capabilities.accept', 'workspaces.recipe'],
          env: tokenEnv,
        })
        const check = parity.check

        yield* check('b8a-review-comment', ['review', 'comment', seeded.review, 'greeting.txt:1', 'Capitalize it'])
        yield* check('b8a-inbox', ['inbox'])
        yield* check('b8a-inbox-all', ['inbox', '--all'])
        yield* check('b8a-memory-note', ['memory', 'note', 'parity note for the remote batch', '--tags', 'render,parity'])
        yield* check('b8a-sessions-enable', ['sessions', 'enable', 'claude'])
        yield* check('b8a-sessions-off', ['sessions', 'enable', 'claude', '--off'])
        yield* check('b8a-wake', ['wake', seeded.thread, 'on', 'timer', '30m', '--message', 'Check the deploy.'])
        // No route on this thread: the local CLI refuses the wake as the server does, never storing one the server would not run.
        const unrouted = (yield* notre(dirs, ['threads', 'new', 'no route'])).stdout.split('\n')[0] ?? ''
        const refused = yield* check('b8a-wake-unrouted', ['wake', unrouted, 'on', 'timer', '30m', '--message', 'Check the deploy.'])
        assert.isFalse(refused.local.success, refused.local.output)

        // Destructive or consuming: the local run grants/consumes, so a reset puts the state back for the remote one.
        yield* consumed({
          parity,
          dirs,
          name: 'b8a-trust',
          localArgs: ['trust', '--yes'],
          remoteArgs: ['trust', '--yes'],
          again: Effect.asVoid(notre(dirs, ['trust', 'revoke', '--yes'])),
        })
        yield* consumed({
          parity,
          dirs,
          name: 'b8a-mcp-add',
          localArgs: ['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp'],
          remoteArgs: ['mcp', 'add', 'offline', '--url', 'http://127.0.0.1:9/mcp'],
          again: Effect.asVoid(notre(dirs, ['mcp', 'remove', 'offline', '--yes'])),
        })
        // A second unread row for the remote read: the seeded one is read locally, and the ids are the same placeholder.
        const unreadId = () =>
          Effect.gen(function* () {
            const listed = Schema.decodeUnknownSync(InboxItems)((yield* notre(dirs, ['inbox', '--json'], tokenEnv)).stdout)

            const unread = listed.items.find(item => item.status === 'unread')
            assert.isDefined(unread, 'a row to mark read')
            return unread?.id ?? '<none>'
          })
        const localRead = yield* notre(dirs, ['inbox', 'read', seeded.inboxId], tokenEnv)
        assert.isTrue((yield* notify(dirs)).success)
        const remoteRead = yield* notre(dirs, ['inbox', 'read', yield* unreadId(), '--remote-url', parity.url], tokenEnv)
        const [readHere, readThere] = [transcript(['inbox', 'read', '<id>'], localRead, dirs), transcript(['inbox', 'read', '<id>'], remoteRead, dirs)]
        if (readHere !== readThere) parity.mismatches.push(`b8a-inbox-read\n--- local\n${readHere}\n--- remote\n${readThere}`)

        // The local failure and the wire failure render the same typed error (`ReviewNotFound`), so both name the review.
        const missing = yield* notre(dirs, ['review', 'comment', 'no-such-review', 'greeting.txt:1', 'Parity'])
        const missingRemote = yield* notre(dirs, ['review', 'comment', 'no-such-review', 'greeting.txt:1', 'Parity', '--remote-url', parity.url], tokenEnv)
        assert.isFalse(missing.success, missing.output)
        assert.isFalse(missingRemote.success, missingRemote.output)
        assert.strictEqual(missingRemote.failure?.message, missing.failure?.message)
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One `notre serve`, a scripted gated turn, two boots per case and the repository-free commands: over 2 s at load 30.
    120_000,
  )
})
