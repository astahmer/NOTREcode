import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Question } from '@notrecode/agent-loop/questions'
import { waitingQuestionsOf } from '../src/waiting-questions.ts'

/**
 * The reverse of a question's link (`plugins/agent-loop/README.md`): the item's side is
 * derived from the question's own record, so the Questions link stays the single source of truth and the item stores
 * nothing. The board with both plugins loaded is `plugins/workstream/test/questions-work-items.test.ts`.
 */

const question = (id: string, question: string, links: Question['links']): Question =>
  ({
    id,
    askedBy: 'agent:coder',
    recipient: 'person',
    threadId: null,
    question,
    options: [],
    multiSelect: false,
    allowCustom: true,
    preview: null,
    status: 'open',
    answer: null,
    links,
    createdAt: 1_000,
    expiresAt: 2_000,
  }) satisfies Question

const check = (value: string): Question['links'][number] => ({ kind: 'check', value })
const plan = (value: string): Question['links'][number] => ({ kind: 'plan', value })

describe('workstream items: the questions they wait on', () => {
  it.effect('reads the item a question links to by the id alone, through a check link or a plan fragment', () =>
    Effect.sync(() => {
      const questions = [
        question('q:aaaaaaaa1', 'Ship on Friday?', [check('aaaa0001')]),
        question('q:bbbbbbbb2', 'Keep the old API?', [plan('plans/work/files.md#aaaa0001')]),
        question('q:cccccccc3', 'Another item entirely', [check('bbbb0002'), plan('plans/work/other.md#bbbb0002')]),
        question('q:dddddddd4', 'About a commit', [{ kind: 'commit', value: 'aaaa0001' }]),
      ]
      assert.deepStrictEqual(
        waitingQuestionsOf({ id: 'aaaa0001', questions }).map(each => [each.id, each.question]),
        [
          ['q:aaaaaaaa1', 'Ship on Friday?'],
          ['q:bbbbbbbb2', 'Keep the old API?'],
        ],
        'both link kinds name the item, a link to another id does not, and a commit that happens to share the shape proves nothing',
      )
      assert.deepStrictEqual(
        waitingQuestionsOf({ id: 'bbbb0002', questions }).map(each => each.id),
        ['q:cccccccc3'],
      )
      assert.deepStrictEqual(waitingQuestionsOf({ id: 'ffff0003', questions }), [], 'an item no question names waits on nothing')
      assert.deepStrictEqual(waitingQuestionsOf({ id: 'aaaa0001', questions: [] }), [], 'with no open question at all, nothing waits')
    }),
  )

  it.effect('a question that names the item twice is one row, in the record’s order', () =>
    Effect.sync(() => {
      const twice = question('q:eeeeeeee5', 'Twice?', [check('aaaa0001'), plan('plans/work/files.md#aaaa0001')])
      assert.deepStrictEqual(
        waitingQuestionsOf({ id: 'aaaa0001', questions: [twice] }).map(each => each.id),
        ['q:eeeeeeee5'],
      )
    }),
  )
})
