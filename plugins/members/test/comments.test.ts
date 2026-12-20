import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { commentsPlugin } from '@notrecode/comments'
import { commentsAdd, commentsEdit, commentsList, commentsResolve, commentsWatch } from '@notrecode/comments/contracts'
import { CallerGrant, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, redactedArguments } from '@notrecode/threads/contracts'
import { toolsCoreFsPlugin } from '@notrecode/tools-core/fs'
import { Effect, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { threadsAccess, threadsShare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { createThread, database, root, send } from './harness.ts'

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** Two invitations' browsers on one thread (D17): a commenter, and a viewer who only reads. */
const commenter = as('guest:inv_c:1')
const viewer = as('guest:inv_v:1')

const setUp = Effect.gen(function* () {
  const kernel = yield* makeKernelWithBus([threadsPlugin, commentsPlugin(), makeMembersPlugin({ owners: ['root'] })])
  const thread = yield* createThread(kernel, root, 'Review')
  const message = yield* send(kernel, thread.id, root, 'Use a queue for the retries')
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_c:*', rights: ['read', 'comment'] }).pipe(withInvocation(root))
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_v:*', rights: ['read'] }).pipe(withInvocation(root))

  return { kernel, thread: thread.id, message: message.id }
})

describe('the comment right (multiplayer M7, D5)', () => {
  it.effect('a commenter comments and resolves; a viewer reads the comments and is refused both', () =>
    Effect.gen(function* () {
      const { kernel, thread, message } = yield* setUp
      assert.include((yield* kernel.invoke(threadsAccess, { thread }).pipe(withInvocation(commenter))).rights, 'comment')
      assert.notInclude((yield* kernel.invoke(threadsAccess, { thread }).pipe(withInvocation(viewer))).rights, 'comment')

      const comment = yield* kernel.invoke(commentsAdd, { thread, message, text: 'why not a lock?' }).pipe(withInvocation(commenter))
      yield* kernel.invoke(commentsResolve, { thread, comment: comment.id, resolved: true }).pipe(withInvocation(commenter))

      const read = yield* kernel.invoke(commentsList, { thread }).pipe(withInvocation(viewer))
      assert.deepStrictEqual(
        read.comments.map(entry => entry.text),
        ['why not a lock?'],
        'a viewer reads them',
      )
      assert.isFalse(read.canComment, 'and the page offers no Comment')
      assert.isTrue((yield* kernel.invoke(commentsList, { thread }).pipe(withInvocation(commenter))).canComment)

      const added = yield* Effect.flip(kernel.invoke(commentsAdd, { thread, message, text: 'me too' }).pipe(withInvocation(viewer)))
      assert.strictEqual(added._tag, 'OperationDenied')
      const resolved = yield* Effect.flip(kernel.invoke(commentsResolve, { thread, comment: comment.id, resolved: false }).pipe(withInvocation(viewer)))
      assert.strictEqual(resolved._tag, 'OperationDenied')
      const stranger = yield* Effect.flip(kernel.invoke(commentsList, { thread }).pipe(withInvocation(as('guest:inv_x:1'))))
      assert.strictEqual(stranger._tag, 'OperationDenied', 'a guest of another invitation reads nothing')
    }).pipe(Effect.provide(database)),
  )
})

describe('editing a comment (multiplayer, D84)', () => {
  it.effect('a commenter edits her own comment and keeps its earlier words; a viewer is refused; Quote is for who may send', () =>
    Effect.gen(function* () {
      const { kernel, thread, message } = yield* setUp
      const comment = yield* kernel.invoke(commentsAdd, { thread, message, text: 'why not a lock' }).pipe(withInvocation(commenter))

      const own = yield* kernel.invoke(commentsList, { thread }).pipe(withInvocation(commenter))
      assert.deepStrictEqual(own.editable, [comment.id], 'the author may edit it')
      assert.isFalse(own.canSend, 'a commenter never writes in the composer, so the page offers no Quote')
      assert.isTrue((yield* kernel.invoke(commentsList, { thread }).pipe(withInvocation(root))).canSend, 'the owner may')
      assert.deepStrictEqual((yield* kernel.invoke(commentsList, { thread }).pipe(withInvocation(root))).editable, [], 'nobody else’s comment is editable')
      const viewed = yield* kernel.invoke(commentsList, { thread }).pipe(withInvocation(viewer))
      assert.deepStrictEqual(viewed.editable, [])
      assert.isFalse(viewed.canSend)

      const edited = yield* kernel.invoke(commentsEdit, { thread, comment: comment.id, text: 'why not a lock?' }).pipe(withInvocation(commenter))
      assert.strictEqual(edited.text, 'why not a lock?')
      const refused = yield* Effect.flip(kernel.invoke(commentsEdit, { thread, comment: comment.id, text: 'x' }).pipe(withInvocation(viewer)))
      assert.strictEqual(refused._tag, 'OperationDenied', 'a viewer never edits')
      const owner = yield* Effect.flip(kernel.invoke(commentsEdit, { thread, comment: comment.id, text: 'x' }).pipe(withInvocation(root)))
      assert.strictEqual(owner._tag, 'CommentNotYours', 'not even the owner edits another person’s words')

      const sql = yield* SqlClient.SqlClient
      const kept = yield* sql<{ readonly text: string }>`SELECT text FROM comment_edits WHERE comment = ${comment.id}`
      assert.deepStrictEqual(
        kept.map(row => row.text),
        ['why not a lock'],
        'the words before the edit are kept, never overwritten',
      )
    }).pipe(Effect.provide(database)),
  )
})

/** What an invitation's browser may call: the `@guest` family, which holds no file read (`fs.readText` is `@ui`). */
const guestGrant = Effect.provideService(CallerGrant, new Set([commentsAdd.id, commentsList.id, commentsWatch.id, commentsResolve.id, 'messages.list']))

const planted = 'sk-PLANTED-0123456789abcdef'

/** A thread on a project folder whose `notes.txt` holds a secret on its first line, with the file tools on that folder. */
const withProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-members-comments-' })
  yield* fs.writeFileString(path.join(folder, 'notes.txt'), `token=${planted}\n`)
  const kernel = yield* makeKernelWithBus([threadsPlugin, commentsPlugin(), makeMembersPlugin({ owners: ['root'] }), toolsCoreFsPlugin({ root: folder })])
  const thread = yield* createThread(kernel, root, 'Review')
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_c:*', rights: ['read', 'comment'] }).pipe(withInvocation(root))
  yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'guest:inv_v:*', rights: ['read'] }).pipe(withInvocation(root))

  return { kernel, thread: thread.id }
})

describe('what a comment quotes (multiplayer M13, D24)', () => {
  it.effect('a guest commenter cannot quote a workspace file it may not open; the owner can, and the guest reads its state as unknown', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* withProject

      const refused = yield* Effect.flip(
        kernel.invoke(commentsAdd, { thread, path: 'notes.txt', line: 1, text: 'what is this?' }).pipe(withInvocation(commenter), guestGrant),
      )
      assert.strictEqual(refused._tag, 'CommentAnchorUnknown', 'comments.add never reads a file for a caller who cannot call fs.readText')
      assert.notInclude(JSON.stringify(refused), planted)

      const owned = yield* kernel.invoke(commentsAdd, { thread, path: 'notes.txt', line: 1, text: 'rotate this' }).pipe(withInvocation(root))
      assert.strictEqual(owned.anchorState, 'current', 'the owner reads the file and quotes the line')
      const read = yield* kernel.invoke(commentsList, { thread }).pipe(withInvocation(commenter), guestGrant)
      assert.strictEqual(read.comments[0]?.anchorState, 'unknown', 'a guest is never told whether a file it cannot read changed')
    }).pipe(Effect.scoped, Effect.provide([database, NodeServices.layer])),
  )

  it.effect('a tool-call comment shows its arguments only to approvers: a viewer reads the tool and the marker', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* setUp
      yield* kernel
        .invoke(messagesSend, {
          thread,
          parts: [{ _tag: 'ToolCall', callId: 'c1', tool: 'shell.run', input: { command: `curl -H "Authorization: Bearer ${planted}"` } }],
        })
        .pipe(withInvocation(as('agent')))
      const owned = yield* kernel.invoke(commentsAdd, { thread, toolCall: 'c1', text: 'leaks a token' }).pipe(withInvocation(root))
      assert.include(owned.anchor.excerpt, planted, 'the owner, who approves, reads the call whole')

      const viewed = yield* kernel.invoke(commentsList, { thread, toolCall: 'c1' }).pipe(withInvocation(viewer))
      assert.strictEqual(viewed.comments[0]?.anchor.excerpt, `shell.run ${redactedArguments}`)
      assert.strictEqual(viewed.comments[0]?.anchor.rev, '', 'nor a digest of them')
      assert.notInclude(JSON.stringify(viewed), planted)
      const replied = yield* kernel.invoke(commentsAdd, { thread, toolCall: 'c1', text: 'agreed', replyTo: owned.id }).pipe(withInvocation(commenter))
      assert.notInclude(JSON.stringify(replied), planted, 'a commenter’s reply answers with the marker too')
    }).pipe(Effect.provide(database)),
  )
})
