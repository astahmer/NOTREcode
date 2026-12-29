import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { questionsAsk, questionsBoard } from '../src/question-contracts.ts'
import { scratch, session } from './harness.ts'

/**
 * Ask 8f99xdm8 (`.tmp/questions-list/2026-12-28/plan.md`, point 2a): a question in a thread the reader cannot read is removed
 * in SQL before the counts, the page and the opened row are computed. It is not counted, and it leaves no hole in a page.
 * The members plugin decides readability (`threads.access`), so the whole runtime boots, as questions-answer-authority does.
 *
 * The rule for asks (`plugins/members/src/ask-reads.ts`, `makeAskReads`): an ask written in a plan file is a line of the
 * project, so whoever reads the project sees it, with no thread (its `threadId` is null) and no thread's id or title. A
 * captured ask follows the right to read the threads it is linked to: unreadable, it is neither listed, counted nor opened.
 *
 * A thread belongs to an organization through its project: bob is a member of `acme`, whose project holds his thread; the
 * person's thread sits in `vault`, a project bob does not belong to.
 */

const person: Participant = { id: 'local', kind: 'human' }
const bob: Participant = { id: 'bob', kind: 'human' }

/** The reader acts as itself; the agent asks on the reader's behalf in the thread named. */
const as = (participant: Participant, scope: { readonly thread?: string } = {}) =>
  withInvocation({ participant, scope, correlationId: `test-${participant.id}` })

const body = Effect.gen(function* () {
  const kernel = yield* Kernel
  const fs = yield* FileSystem.FileSystem
  const readable = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'questions-readable-' }))
  const hidden = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'questions-hidden-' }))
  yield* kernel.invokeEncoded('projects.add', { path: readable }).pipe(as(person))
  yield* kernel.invokeEncoded('projects.add', { path: hidden }).pipe(as(person))
  yield* kernel.invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' }).pipe(as(person))
  yield* kernel.invokeEncoded('orgs.projects.add', { org: 'acme', project: readable }).pipe(as(person))
  yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'bob', role: 'member' }).pipe(as(person))
  yield* kernel.invokeEncoded('orgs.create', { id: 'vault', name: 'Vault' }).pipe(as(person))
  yield* kernel.invokeEncoded('orgs.projects.add', { org: 'vault', project: hidden }).pipe(as(person))

  // Bob's thread and his question are stored first, so the unreadable question is newer: sorted first, it would take bob's
  // one-row page if the SQL did not remove it.
  const own = yield* kernel.invoke(threadsCreate, { title: 'Bob’s own', project: readable }).pipe(as(bob))
  yield* kernel
    .invoke(questionsAsk, { questions: [{ question: 'Bob asks?' }], threadId: own.id, wait: false })
    .pipe(as({ id: 'agent:coder', kind: 'agent', onBehalfOf: bob }, { thread: own.id }))

  const hiddenThread = yield* kernel.invoke(threadsCreate, { title: 'Private to the person', project: hidden }).pipe(as(person))
  yield* kernel
    .invoke(questionsAsk, { questions: [{ question: 'Hidden asks?' }], threadId: hiddenThread.id, wait: false })
    .pipe(as({ id: 'agent:coder', kind: 'agent', onBehalfOf: person }, { thread: hiddenThread.id }))

  // A plan ask lives in bob's readable project, but its link names the hidden thread. A plan ask is a line of the project,
  // so bob sees it, with the hidden thread left out of it: its `threadId` is null and neither the thread's id nor its title
  // reaches him.
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.join(readable, 'plans', 'work'), { recursive: true })
  yield* fs.writeFileString(
    path.join(readable, 'plans', 'work', 'asks.md'),
    ['---', 'work: workstream', 'id: wsqst003', '---', '# Asks', '', '- [ ] Hidden ask link? ^ak000011 state:open owner:person'].join('\n'),
  )
  yield* kernel.invokeEncoded('workstream.link', { threadId: hiddenThread.id, nodes: ['ak000011'], root: readable }).pipe(as(person))

  // A captured ask, asked in the hidden thread, follows the right to read that thread: only the person reads it.
  // The captured file belongs to the repository it is captured from (`root`): the board reads the projects' roots, so it is
  // the hidden project, not the scratch workspace the runtime runs in.
  const captureAnswer = yield* kernel
    .invokeEncoded('workstream.asks.capture', {
      root: hidden,
      thread: hiddenThread.id,
      messages: [{ seq: 1, text: 'Which colour should the hidden door get?' }],
      apply: true,
    })
    .pipe(as(person))
  assert.include(JSON.stringify(captureAnswer), 'Which colour', 'the capture writes the ask')

  // The person sees what is asked of them: the question, the plan ask and the captured ask. Bob's own question is not theirs.
  const personBoard = yield* kernel.invoke(questionsBoard, {}).pipe(as(person))
  assert.deepStrictEqual(
    personBoard.rows.map(row => row.text).toSorted(),
    ['Hidden ask link?', 'Hidden asks?', 'Which colour should the hidden door get?'],
    'the person sees what is asked of them; bob’s question is not theirs',
  )
  assert.strictEqual(personBoard.groups.open, 3)

  // Bob reads his list page by page, one row a page, until there is no next page: exactly the rows he may read, each once.
  const walked: Array<(typeof personBoard.rows)[number]> = []
  let cursor: string | undefined
  let firstGroups: typeof personBoard.groups | undefined
  do {
    const page = yield* kernel.invoke(questionsBoard, { group: 'open', limit: 1, ...(cursor === undefined ? {} : { after: cursor }) }).pipe(as(bob))
    firstGroups ??= page.groups
    assert.isAtMost(page.rows.length, 1, 'a page of one row holds at most one row')
    walked.push(...page.rows)
    cursor = page.next ?? undefined
  } while (cursor !== undefined && walked.length < 10)
  assert.deepStrictEqual(
    walked.map(row => row.text).toSorted(),
    ['Bob asks?', 'Hidden ask link?'],
    'bob reads his question and the plan ask; the unreadable question and the captured ask are not read',
  )
  assert.strictEqual(new Set(walked.map(row => row.id)).size, walked.length, 'each row once')
  assert.strictEqual(firstGroups?.open, walked.length, 'the number of open rows is the number of rows he reads')
  assert.strictEqual(walked.length, 2)

  // The plan ask is listed for bob with no thread, and what he gets never names the hidden thread.
  const bobAll = yield* kernel.invoke(questionsBoard, {}).pipe(as(bob))
  const planRow = walked.find(row => row.text === 'Hidden ask link?')
  assert.isDefined(planRow, 'bob sees the plan ask')
  const planOpened = yield* kernel.invoke(questionsBoard, { row: planRow.id }).pipe(as(bob))
  assert.strictEqual(planOpened.opened?.id, planRow.id, 'the plan ask opens for bob')
  assert.strictEqual(planOpened.opened?.threadId, null, 'the plan ask shows no thread bob cannot read')
  for (const answer of [JSON.stringify(bobAll), JSON.stringify(planOpened)]) {
    assert.notInclude(answer, hiddenThread.id, 'no answer names the unreadable thread')
    assert.notInclude(answer, 'Private to the person', 'no answer names the unreadable thread’s title')
  }

  // Opening a row bob may not read returns nothing: not listed, not counted, not even as the opened row.
  const hiddenRow = personBoard.rows.find(row => row.text === 'Hidden asks?')
  assert.isDefined(hiddenRow, 'the person sees the hidden question')
  const hiddenOpened = yield* kernel.invoke(questionsBoard, { row: hiddenRow.id }).pipe(as(bob))
  assert.strictEqual(hiddenOpened.opened, null, 'an unreadable row is never opened')
  const captured = personBoard.rows.find(row => row.text === 'Which colour should the hidden door get?')
  assert.isDefined(captured, 'the person sees the captured ask')
  const capturedOpened = yield* kernel.invoke(questionsBoard, { row: captured.id }).pipe(as(bob))
  assert.strictEqual(capturedOpened.opened, null, 'a captured ask in an unreadable thread is never opened for bob')
  assert.notInclude(JSON.stringify(capturedOpened), 'Which colour', 'bob’s answer does not carry the captured ask’s words')
  const bobWhole = yield* kernel.invoke(questionsBoard, { group: 'open' }).pipe(as(bob))
  assert.notInclude(JSON.stringify(bobWhole), 'Which colour', 'the captured ask is in no page bob reads')
  assert.notInclude(JSON.stringify(bobWhole), 'Hidden asks?', 'the unreadable question is in no page bob reads')
})

describe('questions.board: an unreadable thread is neither counted nor paged', () => {
  // The whole runtime boots on a scratch home (config, SQLite, every built-in): above the 10 s default.
  it.live(
    'the reader who cannot read a thread sees no count, no row and no hole for it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' } },
          body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
