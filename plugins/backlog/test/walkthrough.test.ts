import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { boardWalkthrough } from '../src/ui-metadata.ts'

const decode = Schema.decodeUnknownResult(UiContribution)

const step = (target: string) => ({ target, title: 'Step', text: 'One short sentence.' })

describe('the board’s walkthrough declaration', () => {
  it('decodes as a UI contribution, with four steps pointing at real toolbar controls', () => {
    const decoded = Schema.decodeUnknownSync(UiContribution)(boardWalkthrough)
    assert.deepStrictEqual(decoded, boardWalkthrough)
    assert.deepStrictEqual(
      boardWalkthrough.steps.map(each => [each.title, each.target]),
      [
        ['Pick a layout', '[data-backlog-layout-switch]'],
        ['Filter the board', '#backlog-search'],
        ['Open display options', '#backlog-display-toggle'],
        ['Add an item', '#backlog-new'],
      ],
    )
    assert.isTrue(
      boardWalkthrough.steps.every(each => each.text.length < 90),
      'every sentence fits on one line',
    )
    assert.deepStrictEqual(
      boardWalkthrough.steps.map(each => each.text),
      [
        'The feed shows items by day; your search and filters stay when you switch.',
        "Looks in titles and descriptions; an item's short id works too.",
        'Group by assignee, priority or label, and pick what cards show.',
        'Press C to add one from anywhere on the board.',
      ],
    )
    assert.deepStrictEqual(boardWalkthrough.steps[3]?.phoneText, 'Write a title first; a description can follow.')
  })

  it('refuses a fifth step and a free selector, and accepts the three target forms', () => {
    const base = {
      _tag: 'Walkthrough' as const,
      plugin: 'test',
      id: 'test.board',
      title: 'Show me around the board',
      panel: 'test.board',
      steps: [step('#one'), step('[data-two]'), step('[data-two="value"]')],
    }
    assert.isTrue(decode(base).pipe(result => result._tag === 'Success'))
    assert.isTrue(decode({ ...base, steps: [...base.steps, step('#four'), step('#five')] })._tag === 'Failure', 'five steps is too many')
    for (const free of ['div > button', '#one .child', '.toolbar button', '[data-x="a b"]']) {
      assert.isTrue(decode({ ...base, steps: [step(free)] })._tag === 'Failure', `${free} is not a constrained target`)
    }
  })
})
