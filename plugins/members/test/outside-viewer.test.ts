import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { commentsPlugin } from '@notrecode/comments'
import { commentsList } from '@notrecode/comments/contracts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { runsPlugin } from '@notrecode/runs'
import { runsList } from '@notrecode/runs/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate, threadsFork, threadsGet, threadsList, threadsTitles } from '@notrecode/threads/contracts'
import { Effect, Exit } from 'effect'
// The real artifacts plugin, by path: a package dependency would link the artifact store into members for one test.
import { artifactsGet, artifactsPut } from '../../artifacts/src/contracts.ts'
import { artifactsPlugin } from '../../artifacts/src/plugin.ts'
import { membersAdd, membersList, orgsCreate, orgsGet, orgsList, threadsAccess, threadsShare } from '../src/contracts.ts'
import { makeMembersPlugin } from '../src/plugin.ts'
import { alice, createThread, database, root, send } from './harness.ts'

/**
 * Multiplayer M40 (D106): a viewer from outside the team. The installation has an organization (the team), Alice is in
 * it, and the owner invites Vi, who belongs to no organization, to view one thread. Vi is the invitation's browser guest
 * (`guest:inv_vi:1`, what `invites.create` and `web.redeem` make): she reads that thread and nothing else the team has —
 * no other thread, its messages, comments, runs or files, and nothing about the organization — while Alice keeps reading
 * the team's thread as before.
 */

const as = (id: string): Invocation => ({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })

/** The browser Vi opened the owner's View invitation in: the guest pattern `invites.create` shares is `guest:inv_vi:*`. */
const vi = as('guest:inv_vi:1')

const kernelOf = () =>
  makeKernelWithBus([
    threadsPlugin,
    runsPlugin(),
    commentsPlugin(),
    artifactsPlugin({ expose: false, store: 'sqlite' }),
    makeMembersPlugin({ owners: ['root'] }),
  ])

/** The failure behind an `Exit`, for asserting it is the members guard's refusal. */
const refused = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? assert.fail('expected a refusal, the call succeeded') : JSON.stringify(exit.cause))

/** The team: an organization the owner made, Alice a member, a thread of the team's and one the owner shares with Vi. */
const team = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
    const teamThread = yield* createThread(kernel, root, 'Team roadmap')
    yield* send(kernel, teamThread.id, root, 'the team only: pricing moves in March')
    const invited = yield* createThread(kernel, root, 'Review')
    yield* send(kernel, invited.id, root, 'retries capped at three')
    yield* kernel.invoke(threadsShare, { thread: invited.id, with: 'guest:inv_vi:*', rights: ['read'] }).pipe(withInvocation(root))
    const teamFile = yield* kernel.invoke(artifactsPut, { text: 'the team plan', name: 'plan.md', thread: teamThread.id }).pipe(withInvocation(root))
    const invitedFile = yield* kernel.invoke(artifactsPut, { text: 'the review notes', name: 'notes.md', thread: invited.id }).pipe(withInvocation(root))

    return { teamThread: teamThread.id, invited: invited.id, teamFile: teamFile.id, invitedFile: invitedFile.id }
  })

describe('a viewer from outside the team (multiplayer M40)', () => {
  it.effect('reads the one thread she was invited to, and every other read of the team is refused or filtered out', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const { teamThread, invited, teamFile, invitedFile } = yield* team(kernel)

      // The one thread: listed, read, its file opened, never written.
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(vi))).threads.map(thread => thread.id),
        [invited],
        'her list names the invited thread alone',
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsTitles, { threads: [invited, teamThread] }).pipe(withInvocation(vi))).threads.map(row => row.id),
        [invited],
        'a title read drops the team thread',
      )
      assert.lengthOf((yield* kernel.invoke(messagesList, { thread: invited }).pipe(withInvocation(vi))).messages, 1)
      assert.deepStrictEqual((yield* kernel.invoke(threadsAccess, { thread: invited }).pipe(withInvocation(vi))).rights, ['read'])
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: invitedFile, include: 'text' }).pipe(withInvocation(vi))).text, 'the review notes')
      assert.include(refused(yield* Effect.exit(send(kernel, invited, vi, 'let me write'))), 'has no queue grant', 'a viewer never sends')
      assert.include(refused(yield* Effect.exit(kernel.invoke(threadsCreate, { title: 'Mine' }).pipe(withInvocation(vi)))), 'OperationDenied')

      // Everything else the team has: refused by the members guard, whatever she names.
      const elsewhere: ReadonlyArray<readonly [string, Exit.Exit<unknown, unknown>]> = [
        ['threads.get', yield* Effect.exit(kernel.invoke(threadsGet, { thread: teamThread }).pipe(withInvocation(vi)))],
        ['threads.access', yield* Effect.exit(kernel.invoke(threadsAccess, { thread: teamThread }).pipe(withInvocation(vi)))],
        ['messages.list', yield* Effect.exit(kernel.invoke(messagesList, { thread: teamThread }).pipe(withInvocation(vi)))],
        ['comments.list', yield* Effect.exit(kernel.invoke(commentsList, { thread: teamThread }).pipe(withInvocation(vi)))],
        ['runs.list', yield* Effect.exit(kernel.invoke(runsList, { threadId: teamThread }).pipe(withInvocation(vi)))],
        ['artifacts.get', yield* Effect.exit(kernel.invoke(artifactsGet, { id: teamFile, include: 'text' }).pipe(withInvocation(vi)))],
      ]
      for (const [operation, exit] of elsewhere) {
        assert.isTrue(Exit.isFailure(exit), `${operation} of the team thread is refused`)
        assert.include(refused(exit), 'OperationDenied', `${operation}: the members guard's refusal`)
      }

      // Nothing about the organization either: she is in none.
      assert.deepStrictEqual((yield* kernel.invoke(orgsList, {}).pipe(withInvocation(vi))).orgs, [], 'she belongs to no organization')
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(orgsGet, { org: 'acme' }).pipe(withInvocation(vi)))), 'the roster is the members’')
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(vi)))), 'so is the member list')
    }).pipe(Effect.provide(database)),
  )

  it.effect('the team keeps what it had: a member reads the team thread and its file, the owner reads everything', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const { teamThread, teamFile } = yield* team(kernel)

      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: teamThread }).pipe(withInvocation(alice))).id, teamThread)
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: teamFile, include: 'text' }).pipe(withInvocation(alice))).text, 'the team plan')
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: teamFile, include: 'text' }).pipe(withInvocation(root))).text, 'the team plan')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a file stored with no thread stays readable by its id, so a card in her thread still draws', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      yield* team(kernel)
      // An agent's `artifacts.put` that named no thread (a card the model drew in her thread): its content-addressed id is
      // known only to a reader of a message that carries it, so refusing it would blank her thread and protect nothing.
      const loose = yield* kernel.invoke(artifactsPut, { text: '<p>chart</p>', mediaType: 'text/html' }).pipe(withInvocation(root))
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: loose.id, include: 'text' }).pipe(withInvocation(vi))).text, '<p>chart</p>')
    }).pipe(Effect.provide(database)),
  )
})

describe('a file her thread carries though it was first stored for another thread (multiplayer M40)', () => {
  it.effect('opens when a message of her thread carries it, and stays refused when none does', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const { teamThread, invited, teamFile } = yield* team(kernel)
      // The owner attaches the same screenshot in the team thread first, then in the thread Vi reads: content-addressed,
      // so the catalog keeps the team thread as the file's thread.
      const shot = { base64: Buffer.from('the same screenshot bytes').toString('base64'), name: 'shot.txt', mediaType: 'text/plain' }
      yield* kernel.invoke(messagesSend, { thread: teamThread, parts: [{ _tag: 'Text', text: 'here' }], attachments: [shot] }).pipe(withInvocation(root))
      const sent = yield* kernel
        .invoke(messagesSend, { thread: invited, parts: [{ _tag: 'Text', text: 'and here' }], attachments: [shot] })
        .pipe(withInvocation(root))
      const ref = sent.parts.find(part => part._tag === 'AttachmentRef')
      const id = ref?._tag === 'AttachmentRef' ? ref.uri.slice('artifact:'.length) : assert.fail('the message carries no attachment')
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id, include: 'none' }).pipe(withInvocation(root))).artifact.thread, teamThread)

      assert.strictEqual(
        (yield* kernel.invoke(artifactsGet, { id, include: 'text' }).pipe(withInvocation(vi))).text,
        'the same screenshot bytes',
        'a picture her thread shows is hers to open',
      )
      assert.include(
        refused(yield* Effect.exit(kernel.invoke(artifactsGet, { id: teamFile, include: 'text' }).pipe(withInvocation(vi)))),
        'OperationDenied',
        'a file only the team thread carries stays refused',
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('a fork of a team thread shared with her shows the pictures it copied', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const { teamThread } = yield* team(kernel)
      const shot = { base64: Buffer.from('a chart of March').toString('base64'), name: 'chart.txt', mediaType: 'text/plain' }
      const sent = yield* kernel
        .invoke(messagesSend, { thread: teamThread, parts: [{ _tag: 'Text', text: 'the chart' }], attachments: [shot] })
        .pipe(withInvocation(root))
      const ref = sent.parts.find(part => part._tag === 'AttachmentRef')
      const id = ref?._tag === 'AttachmentRef' ? ref.uri.slice('artifact:'.length) : assert.fail('the message carries no attachment')
      const fork = yield* kernel.invoke(threadsFork, { threadId: teamThread }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsShare, { thread: fork.id, with: 'guest:inv_fk:*', rights: ['read'] }).pipe(withInvocation(root))
      const fk = as('guest:inv_fk:1')

      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id, include: 'text' }).pipe(withInvocation(fk))).text, 'a chart of March')
      assert.include(refused(yield* Effect.exit(kernel.invoke(threadsGet, { thread: teamThread }).pipe(withInvocation(fk)))), 'OperationDenied')
    }).pipe(Effect.provide(database)),
  )
})

describe('a guest cannot list file ids by prefix (multiplayer M40)', () => {
  it.effect('every short id is refused before the store answers, so no ambiguous answer names the team’s files', () =>
    Effect.gen(function* () {
      const kernel = yield* kernelOf()
      const { teamFile, invitedFile } = yield* team(kernel)
      // Loose files, stored with no thread: readable by a full id only a reader of a message carrying it knows.
      const loose = yield* Effect.forEach(
        Array.from({ length: 24 }, (_, index) => `loose card ${index}`),
        text => kernel.invoke(artifactsPut, { text }).pipe(withInvocation(root)),
      )
      const named = new Set([teamFile, ...loose.map(artifact => artifact.id)])
      // `sha256:` and one hex digit is 8 characters, the shortest prefix the store accepts: it matches 1/16 of every file.
      for (const digit of '0123456789abcdef') {
        const exit = yield* Effect.exit(kernel.invoke(artifactsGet, { id: `sha256:${digit}`, include: 'text' }).pipe(withInvocation(vi)))
        const answer = refused(exit)
        assert.include(answer, 'OperationDenied', `sha256:${digit} is the members guard's refusal`)
        for (const id of named) assert.notInclude(answer, id.slice('sha256:'.length, 'sha256:'.length + 16), `sha256:${digit} names no file id`)
      }
      assert.include(
        refused(yield* Effect.exit(kernel.invoke(artifactsGet, { id: invitedFile.slice(0, 20), include: 'text' }).pipe(withInvocation(vi)))),
        'OperationDenied',
        'even a prefix of her own file: the page always names the full id',
      )
      // A member still copies a prefix from a list, as before.
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: teamFile.slice(0, 20), include: 'text' }).pipe(withInvocation(alice))).text, 'the team plan')
      // Her own file by its full id, padded the way a copied id can be, still opens.
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: ` ${invitedFile} `, include: 'text' }).pipe(withInvocation(vi))).text, 'the review notes')
    }).pipe(Effect.provide(database)),
  )
})
