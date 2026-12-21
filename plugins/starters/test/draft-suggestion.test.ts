import { assert, describe, it } from '@effect/vitest'
import { DraftSuggestions } from '@notrecode/runtime-contracts/draft-suggestions'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import { starterSuggestions } from '../src/ui-metadata.ts'

/**
 * The starter tasks reach a draft through the plugin's own `DraftSuggestion`, not a hard-wired call in a shell: a
 * client reads `starters.list` because the declaration names it, and a row writes the task's prompt.
 */
const tasks = [
  { id: 'readme', title: 'Read the README', prompt: 'Read README.md and name the three entry points.', source: 'readme' },
  { id: 'todos', title: 'Pick the next TODO', prompt: 'List the TODO comments in src and pick the smallest fix.', source: 'todos' },
]

describe('the starter tasks as draft suggestions', () => {
  it('decodes as a UI contribution', () => {
    assert.isTrue(Schema.is(UiContribution)(starterSuggestions))
    assert.deepStrictEqual(DraftSuggestions.of([starterSuggestions, { _tag: 'Unknown' }]), [starterSuggestions])
  })

  it("turns starters.list's answer into rows whose pick writes the prompt", () => {
    const rows = DraftSuggestions.rows({ suggestion: starterSuggestions, answer: { project: '/p', tasks, unreadable: 0 } })
    assert.deepStrictEqual(rows, [
      { source: 'starters.tasks', title: 'starter tasks', id: 'readme', label: 'Read the README', insert: tasks[0]?.prompt ?? '' },
      { source: 'starters.tasks', title: 'starter tasks', id: 'todos', label: 'Pick the next TODO', insert: tasks[1]?.prompt ?? '' },
    ])
  })

  it('has no rows without a project', () => {
    assert.deepStrictEqual(DraftSuggestions.rows({ suggestion: starterSuggestions, answer: { project: null, tasks: [], unreadable: 0 } }), [])
  })
})
